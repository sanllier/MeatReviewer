'use strict';

// Pure operations over the review state. Every function mutates `s` in place.

class ModelError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const now = () => new Date().toISOString();

function nextId(s, prefix) {
  s.counters = s.counters || {};
  s.counters[prefix] = (s.counters[prefix] || 0) + 1;
  return `${prefix}${s.counters[prefix]}`;
}

function findThread(s, id) {
  const thread = s.threads.find((t) => t.id === id);
  if (!thread) throw new ModelError(404, `Unknown thread ${id}`);
  return thread;
}

function findComment(s, id) {
  for (const thread of s.threads) {
    const comment = thread.comments.find((c) => c.id === id);
    if (comment) return { thread, comment };
  }
  throw new ModelError(404, `Unknown comment ${id}`);
}

function requireBody(body) {
  if (typeof body !== 'string' || !body.trim()) throw new ModelError(400, 'Comment body is empty');
  return body.replace(/\s+$/, '');
}

function createThread(s, anchor) {
  const { path, oldPath, side, line, startLine = line } = anchor;
  if (typeof path !== 'string' || !path) throw new ModelError(400, 'path is required');
  if (side !== 'old' && side !== 'new') throw new ModelError(400, 'side must be old or new');
  if (!Number.isInteger(line) || line < 1) throw new ModelError(400, 'line must be a positive integer');
  if (!Number.isInteger(startLine) || startLine < 1 || startLine > line) {
    throw new ModelError(400, 'startLine must be between 1 and line');
  }
  const thread = {
    id: nextId(s, 't'),
    path,
    oldPath: oldPath || path,
    side,
    line,
    startLine,
    origLine: line,
    origStartLine: startLine,
    lineText: anchor.lineText ?? '',
    snippet: anchor.snippet || [],
    after: anchor.after || [],
    baseSha: anchor.baseSha || null,
    status: 'open',
    outdated: false,
    detached: false,
    createdAt: now(),
    comments: [],
  };
  s.threads.push(thread);
  return thread;
}

function addComment(s, thread, { author, body, pending }) {
  const comment = {
    id: nextId(s, 'c'),
    author,
    body: requireBody(body),
    createdAt: now(),
    pending: author === 'user' && !!pending,
    reviewId: null,
  };
  thread.comments.push(comment);
  return comment;
}

function isVisible(thread) {
  return thread.comments.some((c) => !c.pending);
}

function pendingComments(s) {
  const out = [];
  for (const thread of s.threads) {
    for (const comment of thread.comments) {
      if (comment.pending) out.push({ thread, comment });
    }
  }
  return out;
}

// Publishes pending comments (all, or only `onlyCommentIds`) as one review.
function submitReview(s, { body = '', onlyCommentIds = null } = {}) {
  const items = pendingComments(s).filter(({ comment }) => !onlyCommentIds || onlyCommentIds.includes(comment.id));
  const summary = typeof body === 'string' ? body.trim() : '';
  if (!items.length && !summary) throw new ModelError(400, 'Nothing to submit: no pending comments and no summary');
  const review = {
    id: nextId(s, 'r'),
    body: summary,
    createdAt: now(),
    commentIds: items.map(({ comment }) => comment.id),
    delivered: false,
    deliveredAt: null,
  };
  for (const { thread, comment } of items) {
    comment.pending = false;
    comment.reviewId = review.id;
    comment.createdAt = review.createdAt;
    // A reviewer reply means the conversation goes on: reopen it and drop Claude's suggestion.
    delete thread.resolveSuggested;
    if (thread.status === 'resolved') {
      thread.status = 'open';
      delete thread.resolvedBy;
    }
  }
  s.reviews.push(review);
  return review;
}

function editComment(s, id, body) {
  const { comment } = findComment(s, id);
  if (comment.author !== 'user' || !comment.pending) {
    throw new ModelError(400, 'Only pending (not yet submitted) comments can be edited');
  }
  comment.body = requireBody(body);
  return comment;
}

function deleteComment(s, id) {
  const { thread, comment } = findComment(s, id);
  if (comment.author !== 'user' || !comment.pending) {
    throw new ModelError(400, 'Only pending (not yet submitted) comments can be deleted');
  }
  thread.comments = thread.comments.filter((c) => c !== comment);
  if (!thread.comments.length) s.threads = s.threads.filter((t) => t !== thread);
  return thread;
}

function setResolved(s, threadId, resolved, by) {
  const thread = findThread(s, threadId);
  if (!isVisible(thread)) throw new ModelError(400, `Thread ${threadId} has not been submitted yet`);
  thread.status = resolved ? 'resolved' : 'open';
  if (resolved) thread.resolvedBy = by;
  else delete thread.resolvedBy;
  delete thread.resolveSuggested;
  return thread;
}

// Claude never resolves a conversation: it can only suggest it, the reviewer decides.
function claudeReply(s, threadId, body, { suggestResolve = false } = {}) {
  const thread = findThread(s, threadId);
  if (!isVisible(thread)) throw new ModelError(400, `Thread ${threadId} has not been submitted yet`);
  const comment = addComment(s, thread, { author: 'claude', body, pending: false });
  if (suggestResolve && thread.status !== 'resolved') thread.resolveSuggested = true;
  else delete thread.resolveSuggested;
  return { thread, comment };
}

// Drops whole conversations (e.g. ones left on files that are no longer in the diff). Irreversible.
function deleteThreads(s, ids) {
  if (!Array.isArray(ids) || !ids.length) throw new ModelError(400, 'ids is required');
  for (const id of ids) findThread(s, id);
  const drop = new Set(ids);
  const commentIds = new Set(s.threads.filter((t) => drop.has(t.id)).flatMap((t) => t.comments.map((c) => c.id)));
  s.threads = s.threads.filter((t) => !drop.has(t.id));
  for (const review of s.reviews) review.commentIds = review.commentIds.filter((id) => !commentIds.has(id));
  return ids.length;
}

function takeUndelivered(s) {
  const reviews = s.reviews.filter((r) => !r.delivered);
  for (const review of reviews) {
    review.delivered = true;
    review.deliveredAt = now();
  }
  return reviews;
}

module.exports = {
  ModelError,
  createThread,
  addComment,
  submitReview,
  editComment,
  deleteComment,
  setResolved,
  claudeReply,
  deleteThreads,
  takeUndelivered,
  findThread,
  isVisible,
  pendingComments,
};
