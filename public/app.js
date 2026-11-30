(() => {
  'use strict';

  const TOKEN = document.querySelector('meta[name="mr-token"]').content;
  const POLL_MS = 2000;
  const LARGE_DIFF_LINES = 1500;
  const OTHER_KEY = '__other__';
  const STICKY_GAP = 16; // keep in sync with --sticky-gap

  const $ = (sel, root = document) => root.querySelector(sel);
  const params = new URLSearchParams(location.search);
  const ui = {
    base: params.get('base') || '',
    ctx: Number(params.get('ctx') || 3),
    view: localStorage.getItem('mr.view') === 'split' ? 'split' : 'unified',
    files: localStorage.getItem('mr.files') === 'all' ? 'all' : 'changed', // tree: diff only, or the whole directory
    filter: '',
  };

  let diff = null;
  let diffQuery = '';
  let state = null;
  const cards = new Map(); // card key -> { sig, el }
  const editors = new Map(); // editor key -> editor
  const collapsed = new Map(); // path -> boolean, explicit user choice
  const collapsedDirs = new Set();
  const showResolved = new Set();
  const forcedLarge = new Set();
  const expansions = new Map(); // path -> { id, gaps: Map<index, {top, bottom}>, lines }
  let orderedFiles = [];
  let activePath = null;
  let lastNewEditorKey = null;
  let focusKey = null;
  let deferred = false;
  let knownClaudeComments = null;
  let unseen = 0;
  // "All files" mode: the tree lists the whole working directory and the page shows one selected file.
  let allFiles = null; // { files: [path], hash }
  let selectedPath = null;
  const browse = new Map(); // path -> { ver, loading, lines, binary, tooLarge, error, file }
  const dirOpenAll = new Map(); // dir path -> explicit open/closed choice in All files mode
  let hotDirs = new Set(); // dirs holding changes or conversations: open by default in All files mode
  let unreadPaths = new Map(); // path -> Claude replies not seen yet

  // ---------- octicons ----------

  const ICONS = {
    'chevron-down': 'M12.78 5.22a.749.749 0 0 1 0 1.06l-4.25 4.25a.749.749 0 0 1-1.06 0L3.22 6.28a.749.749 0 1 1 1.06-1.06L8 8.939l3.72-3.719a.749.749 0 0 1 1.06 0Z',
    'chevron-up': 'M3.22 10.53a.749.749 0 0 1 0-1.06l4.25-4.25a.749.749 0 0 1 1.06 0l4.25 4.25a.749.749 0 1 1-1.06 1.06L8 6.811 4.28 10.53a.749.749 0 0 1-1.06 0Z',
    'chevron-right': 'M6.22 3.22a.75.75 0 0 1 1.06 0l4.25 4.25a.75.75 0 0 1 0 1.06l-4.25 4.25a.751.751 0 0 1-1.042-.018.751.751 0 0 1-.018-1.042L9.94 8 6.22 4.28a.75.75 0 0 1 0-1.06Z',
    file: 'M2 1.75C2 .784 2.784 0 3.75 0h6.586c.464 0 .909.184 1.237.513l2.914 2.914c.329.328.513.773.513 1.237v9.586A1.75 1.75 0 0 1 13.25 16h-9.5A1.75 1.75 0 0 1 2 14.25Zm1.75-.25a.25.25 0 0 0-.25.25v12.5c0 .138.112.25.25.25h9.5a.25.25 0 0 0 .25-.25V6h-2.75A1.75 1.75 0 0 1 9 4.25V1.5Zm6.75.062V4.25c0 .138.112.25.25.25h2.688l-.011-.013-2.914-2.914-.013-.011Z',
    'file-directory-fill': 'M1.75 1A1.75 1.75 0 0 0 0 2.75v10.5C0 14.216.784 15 1.75 15h12.5A1.75 1.75 0 0 0 16 13.25v-8.5A1.75 1.75 0 0 0 14.25 3H7.5a.25.25 0 0 1-.2-.1l-.9-1.2C6.07 1.26 5.55 1 5 1H1.75Z',
    'file-directory-open-fill': 'M.513 1.513A1.75 1.75 0 0 1 1.75 1h3.5c.55 0 1.07.26 1.4.7l.9 1.2a.25.25 0 0 0 .2.1H13a1 1 0 0 1 1 1v.5H2.75a.75.75 0 0 0 0 1.5h11.978a1 1 0 0 1 .994 1.117L15 13.25A1.75 1.75 0 0 1 13.25 15H1.75A1.75 1.75 0 0 1 0 13.25V2.75c0-.464.184-.91.513-1.237Z',
    'diff-added': 'M2.75 1h10.5c.966 0 1.75.784 1.75 1.75v10.5A1.75 1.75 0 0 1 13.25 15H2.75A1.75 1.75 0 0 1 1 13.25V2.75C1 1.784 1.784 1 2.75 1Zm10.5 1.5H2.75a.25.25 0 0 0-.25.25v10.5c0 .138.112.25.25.25h10.5a.25.25 0 0 0 .25-.25V2.75a.25.25 0 0 0-.25-.25ZM8 4a.75.75 0 0 1 .75.75v2.5h2.5a.75.75 0 0 1 0 1.5h-2.5v2.5a.75.75 0 0 1-1.5 0v-2.5h-2.5a.75.75 0 0 1 0-1.5h2.5v-2.5A.75.75 0 0 1 8 4Z',
    'diff-modified': 'M13.25 1c.966 0 1.75.784 1.75 1.75v10.5A1.75 1.75 0 0 1 13.25 15H2.75A1.75 1.75 0 0 1 1 13.25V2.75C1 1.784 1.784 1 2.75 1ZM2.75 2.5a.25.25 0 0 0-.25.25v10.5c0 .138.112.25.25.25h10.5a.25.25 0 0 0 .25-.25V2.75a.25.25 0 0 0-.25-.25ZM8 10a2 2 0 1 1-.001-3.999A2 2 0 0 1 8 10Z',
    'diff-removed': 'M13.25 1c.966 0 1.75.784 1.75 1.75v10.5A1.75 1.75 0 0 1 13.25 15H2.75A1.75 1.75 0 0 1 1 13.25V2.75C1 1.784 1.784 1 2.75 1ZM2.75 2.5a.25.25 0 0 0-.25.25v10.5c0 .138.112.25.25.25h10.5a.25.25 0 0 0 .25-.25V2.75a.25.25 0 0 0-.25-.25Zm8.5 6.25h-6.5a.75.75 0 0 1 0-1.5h6.5a.75.75 0 0 1 0 1.5Z',
    'diff-renamed': 'M13.25 1c.966 0 1.75.784 1.75 1.75v10.5A1.75 1.75 0 0 1 13.25 15H2.75A1.75 1.75 0 0 1 1 13.25V2.75C1 1.784 1.784 1 2.75 1ZM2.75 2.5a.25.25 0 0 0-.25.25v10.5c0 .138.112.25.25.25h10.5a.25.25 0 0 0 .25-.25V2.75a.25.25 0 0 0-.25-.25Zm9.03 6.03-3.25 3.25a.749.749 0 0 1-1.275-.326.749.749 0 0 1 .215-.734l1.97-1.97H4.75a.75.75 0 0 1 0-1.5h4.69L7.47 5.28a.751.751 0 0 1 .018-1.042.751.751 0 0 1 1.042-.018l3.25 3.25a.75.75 0 0 1 0 1.06Z',
    copy: 'M0 6.75C0 5.784.784 5 1.75 5h1.5a.75.75 0 0 1 0 1.5h-1.5a.25.25 0 0 0-.25.25v7.5c0 .138.112.25.25.25h7.5a.25.25 0 0 0 .25-.25v-1.5a.75.75 0 0 1 1.5 0v1.5A1.75 1.75 0 0 1 9.25 16h-7.5A1.75 1.75 0 0 1 0 14.25Z M5 1.75C5 .784 5.784 0 6.75 0h7.5C15.216 0 16 .784 16 1.75v7.5A1.75 1.75 0 0 1 14.25 11h-7.5A1.75 1.75 0 0 1 5 9.25Zm1.75-.25a.25.25 0 0 0-.25.25v7.5c0 .138.112.25.25.25h7.5a.25.25 0 0 0 .25-.25v-7.5a.25.25 0 0 0-.25-.25Z',
    comment: 'M1 2.75C1 1.784 1.784 1 2.75 1h10.5c.966 0 1.75.784 1.75 1.75v7.5A1.75 1.75 0 0 1 13.25 12H9.06l-2.573 2.573A1.458 1.458 0 0 1 4 13.543V12H2.75A1.75 1.75 0 0 1 1 10.25Zm1.75-.25a.25.25 0 0 0-.25.25v7.5c0 .138.112.25.25.25h2a.75.75 0 0 1 .75.75v2.19l2.72-2.72a.749.749 0 0 1 .53-.22h4.5a.25.25 0 0 0 .25-.25v-7.5a.25.25 0 0 0-.25-.25Z',
    check: 'M13.78 4.22a.75.75 0 0 1 0 1.06l-7.25 7.25a.75.75 0 0 1-1.06 0L2.22 9.28a.751.751 0 0 1 .018-1.042.751.751 0 0 1 1.042-.018L6 10.94l6.72-6.72a.75.75 0 0 1 1.06 0Z',
    'check-circle': 'M0 8a8 8 0 1 1 16 0A8 8 0 0 1 0 8Zm1.5 0a6.5 6.5 0 1 0 13 0 6.5 6.5 0 0 0-13 0Zm10.28-1.72-4.5 4.5a.75.75 0 0 1-1.06 0l-2-2a.751.751 0 0 1 .018-1.042.751.751 0 0 1 1.042-.018l1.47 1.47 3.97-3.97a.751.751 0 0 1 1.042.018.751.751 0 0 1 .018 1.042Z',
    'git-branch': 'M9.5 3.25a2.25 2.25 0 1 1 3 2.122V6A2.5 2.5 0 0 1 10 8.5H6a1 1 0 0 0-1 1v1.128a2.251 2.251 0 1 1-1.5 0V5.372a2.25 2.25 0 1 1 1.5 0v1.836A2.493 2.493 0 0 1 6 7h4a1 1 0 0 0 1-1v-.628A2.25 2.25 0 0 1 9.5 3.25Zm-6 0a.75.75 0 1 0 1.5 0 .75.75 0 0 0-1.5 0Zm8.25-.75a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5ZM4.25 12a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Z',
    'arrow-left': 'M7.78 12.53a.75.75 0 0 1-1.06 0L2.47 8.28a.75.75 0 0 1 0-1.06l4.25-4.25a.751.751 0 0 1 1.042.018.751.751 0 0 1 .018 1.042L4.81 7h7.44a.75.75 0 0 1 0 1.5H4.81l2.97 2.97a.75.75 0 0 1 0 1.06Z',
    sidebar: 'M0 1.75C0 .784.784 0 1.75 0h12.5C15.216 0 16 .784 16 1.75v12.5A1.75 1.75 0 0 1 14.25 16H1.75A1.75 1.75 0 0 1 0 14.25Zm1.75-.25a.25.25 0 0 0-.25.25v12.5c0 .138.112.25.25.25H4.5v-13Zm4.25 0v13h8.25a.25.25 0 0 0 .25-.25V1.75a.25.25 0 0 0-.25-.25Z',
    'fold-up': 'M7.823 1.677 4.927 4.573A.25.25 0 0 0 5.104 5H7.25v3.236a.75.75 0 1 0 1.5 0V5h2.146a.25.25 0 0 0 .177-.427L8.177 1.677a.25.25 0 0 0-.354 0ZM13.75 11a.75.75 0 0 0 0 1.5h.5a.75.75 0 0 0 0-1.5h-.5Zm-3.75.75a.75.75 0 0 1 .75-.75h.5a.75.75 0 0 1 0 1.5h-.5a.75.75 0 0 1-.75-.75ZM7.75 11a.75.75 0 0 0 0 1.5h.5a.75.75 0 0 0 0-1.5h-.5ZM4 11.75a.75.75 0 0 1 .75-.75h.5a.75.75 0 0 1 0 1.5h-.5a.75.75 0 0 1-.75-.75ZM1.75 11a.75.75 0 0 0 0 1.5h.5a.75.75 0 0 0 0-1.5h-.5Z',
    'fold-down': 'm8.177 14.323 2.896-2.896a.25.25 0 0 0-.177-.427H8.75V7.764a.75.75 0 1 0-1.5 0V11H5.104a.25.25 0 0 0-.177.427l2.896 2.896a.25.25 0 0 0 .354 0ZM2.25 5a.75.75 0 0 0 0-1.5h-.5a.75.75 0 0 0 0 1.5h.5ZM6 4.25a.75.75 0 0 1-.75.75h-.5a.75.75 0 0 1 0-1.5h.5a.75.75 0 0 1 .75.75ZM8.25 5a.75.75 0 0 0 0-1.5h-.5a.75.75 0 0 0 0 1.5h.5ZM12 4.25a.75.75 0 0 1-.75.75h-.5a.75.75 0 0 1 0-1.5h.5a.75.75 0 0 1 .75.75Zm2.25.75a.75.75 0 0 0 0-1.5h-.5a.75.75 0 0 0 0 1.5h.5Z',
    unfold: 'm8.177.677 2.896 2.896a.25.25 0 0 1-.177.427H8.75v1.25a.75.75 0 0 1-1.5 0V4H5.104a.25.25 0 0 1-.177-.427L7.823.677a.25.25 0 0 1 .354 0ZM7.25 10.75a.75.75 0 0 1 1.5 0V12h2.146a.25.25 0 0 1 .177.427l-2.896 2.896a.25.25 0 0 1-.354 0l-2.896-2.896A.25.25 0 0 1 5.104 12H7.25v-1.25Zm-5-2a.75.75 0 0 0 0-1.5h-.5a.75.75 0 0 0 0 1.5h.5ZM6 8a.75.75 0 0 1-.75.75h-.5a.75.75 0 0 1 0-1.5h.5A.75.75 0 0 1 6 8Zm2.25.75a.75.75 0 0 0 0-1.5h-.5a.75.75 0 0 0 0 1.5h.5ZM12 8a.75.75 0 0 1-.75.75h-.5a.75.75 0 0 1 0-1.5h.5A.75.75 0 0 1 12 8Zm2.25.75a.75.75 0 0 0 0-1.5h-.5a.75.75 0 0 0 0 1.5h.5Z',
    fold: 'M10.896 2H8.75V.75a.75.75 0 0 0-1.5 0V2H5.104a.25.25 0 0 0-.177.427l2.896 2.896a.25.25 0 0 0 .354 0l2.896-2.896A.25.25 0 0 0 10.896 2ZM8.75 15.25a.75.75 0 0 1-1.5 0V14H5.104a.25.25 0 0 1-.177-.427l2.896-2.896a.25.25 0 0 1 .354 0l2.896 2.896a.25.25 0 0 1-.177.427H8.75v1.25Zm-6.5-6.5a.75.75 0 0 0 0-1.5h-.5a.75.75 0 0 0 0 1.5h.5ZM6 8a.75.75 0 0 1-.75.75h-.5a.75.75 0 0 1 0-1.5h.5A.75.75 0 0 1 6 8Zm2.25.75a.75.75 0 0 0 0-1.5h-.5a.75.75 0 0 0 0 1.5h.5ZM12 8a.75.75 0 0 1-.75.75h-.5a.75.75 0 0 1 0-1.5h.5A.75.75 0 0 1 12 8Zm2.25.75a.75.75 0 0 0 0-1.5h-.5a.75.75 0 0 0 0 1.5h.5Z',
    gear: 'M8 0a8.2 8.2 0 0 1 .701.031C9.444.095 9.99.645 10.16 1.29l.288 1.107c.018.066.079.158.212.224.231.114.454.243.668.386.123.082.233.09.299.071l1.103-.303c.644-.176 1.392.021 1.82.63.27.385.506.792.704 1.218.315.675.111 1.422-.364 1.891l-.814.806c-.049.048-.098.147-.088.294.016.257.016.515 0 .772-.01.147.038.246.088.294l.814.806c.475.469.679 1.216.364 1.891a7.977 7.977 0 0 1-.704 1.217c-.428.61-1.176.807-1.82.63l-1.102-.302c-.067-.019-.177-.011-.3.071a5.909 5.909 0 0 1-.668.386c-.133.066-.194.158-.211.224l-.29 1.106c-.168.646-.715 1.196-1.458 1.26a8.006 8.006 0 0 1-1.402 0c-.743-.064-1.289-.614-1.458-1.26l-.289-1.106c-.018-.066-.079-.158-.212-.224a5.738 5.738 0 0 1-.668-.386c-.123-.082-.233-.09-.299-.071l-1.103.303c-.644.176-1.392-.021-1.82-.63a8.12 8.12 0 0 1-.704-1.218c-.315-.675-.111-1.422.363-1.891l.815-.806c.05-.048.098-.147.088-.294a6.214 6.214 0 0 1 0-.772c.01-.147-.038-.246-.088-.294l-.815-.806C.635 6.045.431 5.298.746 4.623a7.92 7.92 0 0 1 .704-1.217c.428-.61 1.176-.807 1.82-.63l1.102.302c.067.019.177.011.3-.071.214-.143.437-.272.668-.386.133-.066.194-.158.211-.224l.29-1.106C6.009.645 6.556.095 7.299.03 7.53.01 7.764 0 8 0Zm-.571 1.525c-.036.003-.108.036-.137.146l-.289 1.105c-.147.561-.549.967-.998 1.189-.173.086-.34.183-.5.29-.417.278-.97.423-1.529.27l-1.103-.303c-.109-.03-.175.016-.195.045-.22.312-.412.644-.573.99-.014.031-.021.11.059.19l.815.806c.411.406.562.957.53 1.456a4.709 4.709 0 0 0 0 .582c.032.499-.119 1.05-.53 1.456l-.815.806c-.081.08-.073.159-.059.19.162.346.353.677.573.989.02.03.085.076.195.046l1.102-.303c.56-.153 1.113-.008 1.53.27.161.107.328.204.501.29.447.222.85.629.997 1.189l.289 1.105c.029.109.101.143.137.146a6.6 6.6 0 0 0 1.142 0c.036-.003.108-.036.137-.146l.289-1.105c.147-.561.549-.967.998-1.189.173-.086.34-.183.5-.29.417-.278.97-.423 1.529-.27l1.103.303c.109.029.175-.016.195-.045.22-.313.411-.644.573-.99.014-.031.021-.11-.059-.19l-.815-.806c-.411-.406-.562-.957-.53-1.456a4.709 4.709 0 0 0 0-.582c-.032-.499.119-1.05.53-1.456l.815-.806c.081-.08.073-.159.059-.19a6.464 6.464 0 0 0-.573-.989c-.02-.03-.085-.076-.195-.046l-1.102.303c-.56.153-1.113.008-1.53-.27a4.44 4.44 0 0 0-.501-.29c-.447-.222-.85-.629-.997-1.189l-.289-1.105c-.029-.11-.101-.143-.137-.146a6.6 6.6 0 0 0-1.142 0ZM11 8a3 3 0 1 1-6 0 3 3 0 0 1 6 0ZM9.5 8a1.5 1.5 0 1 0-3.001.001A1.5 1.5 0 0 0 9.5 8Z',
    x: 'M3.72 3.72a.75.75 0 0 1 1.06 0L8 6.94l3.22-3.22a.749.749 0 0 1 1.275.326.749.749 0 0 1-.215.734L9.06 8l3.22 3.22a.749.749 0 0 1-.326 1.275.749.749 0 0 1-.734-.215L8 9.06l-3.22 3.22a.751.751 0 0 1-1.042-.018.751.751 0 0 1-.018-1.042L6.94 8 3.72 4.78a.75.75 0 0 1 0-1.06Z',
    plus: 'M7.75 2a.75.75 0 0 1 .75.75V7h4.25a.75.75 0 0 1 0 1.5H8.5v4.25a.75.75 0 0 1-.75.75.75.75 0 0 1-.75-.75V8.5H2.75a.75.75 0 0 1 0-1.5H7V2.75A.75.75 0 0 1 7.75 2Z',
    'no-entry': 'M4.25 7.25a.75.75 0 0 0 0 1.5h7.5a.75.75 0 0 0 0-1.5h-7.5Z M16 8A8 8 0 1 1 0 8a8 8 0 0 1 16 0Zm-1.5 0a6.5 6.5 0 1 0-13 0 6.5 6.5 0 0 0 13 0Z',
  };

  function icon(name, cls = '') {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', `octicon octicon-${name} ${cls}`.trim());
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', '16');
    svg.setAttribute('height', '16');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', ICONS[name]);
    svg.append(path);
    return svg;
  }

  // ---------- helpers ----------

  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'html') el.innerHTML = v;
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const child of children.flat(Infinity)) {
      if (child === null || child === undefined || child === false) continue;
      el.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return el;
  }

  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));

  async function api(method, url, body) {
    const res = await fetch(url, {
      method,
      headers: { 'x-mr-token': TOKEN, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    // The server was restarted with a new token: this page is stale, load a fresh one.
    if (res.status === 403 && data.error === 'Bad token') location.reload();
    if (!res.ok) throw new Error(data.error || `${res.status} ${res.statusText}`);
    return data;
  }

  function toast(message, kind = 'info', onClick = null) {
    const el = h('div', { class: `Toast Toast--${kind}` },
      h('span', { class: 'Toast-icon' }, icon(kind === 'error' ? 'no-entry' : kind === 'success' ? 'check' : 'comment')),
      h('span', { class: 'Toast-content' }, message));
    if (onClick) {
      el.classList.add('clickable');
      el.addEventListener('click', onClick);
    }
    $('#toasts').append(el);
    setTimeout(() => el.remove(), kind === 'error' ? 8000 : 5000);
  }

  const plural = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;

  function relTime(iso) {
    if (!iso) return '';
    const seconds = (Date.now() - Date.parse(iso)) / 1000;
    if (seconds < 45) return 'now';
    if (seconds < 3600) return `${plural(Math.round(seconds / 60), 'minute')} ago`;
    if (seconds < 86400) return `${plural(Math.round(seconds / 3600), 'hour')} ago`;
    return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  }

  const timeEl = (iso) => h('relative-time', {
    class: 'rel-time', datetime: iso, title: iso ? new Date(iso).toLocaleString('en-US') : '',
  }, relTime(iso));

  function refreshTimes() {
    for (const el of document.querySelectorAll('relative-time[datetime]')) el.textContent = relTime(el.getAttribute('datetime'));
  }

  // ---------- syntax highlighting ----------

  const LANGS = {
    swift: 'swift', m: 'objectivec', mm: 'objectivec', h: 'objectivec',
    js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript', ts: 'typescript', tsx: 'typescript',
    py: 'python', rb: 'ruby', kt: 'kotlin', kts: 'kotlin', java: 'java', go: 'go', rs: 'rust',
    c: 'c', cc: 'cpp', cpp: 'cpp', hpp: 'cpp', cs: 'csharp', php: 'php', lua: 'lua', r: 'r',
    json: 'json', yml: 'yaml', yaml: 'yaml', toml: 'ini', ini: 'ini', md: 'markdown',
    sh: 'bash', zsh: 'bash', bash: 'bash', css: 'css', scss: 'scss', less: 'less',
    html: 'xml', xml: 'xml', plist: 'xml', storyboard: 'xml', xib: 'xml', svg: 'xml',
    sql: 'sql', graphql: 'graphql', diff: 'diff',
    Podfile: 'ruby', Fastfile: 'ruby', Gemfile: 'ruby', Appfile: 'ruby', Matchfile: 'ruby',
    Makefile: 'makefile', Dockerfile: 'dockerfile',
  };

  function langFor(filePath) {
    if (!window.hljs) return null;
    const name = filePath.split('/').pop();
    const ext = name.includes('.') ? name.split('.').pop() : '';
    const lang = LANGS[name] || LANGS[ext] || LANGS[ext.toLowerCase()];
    return lang && window.hljs.getLanguage(lang) ? lang : null;
  }

  function codeHtml(text, lang) {
    if (!lang || !text) return esc(text);
    try {
      return window.hljs.highlight(text, { language: lang, ignoreIllegals: true }).value;
    } catch {
      return esc(text);
    }
  }

  // ---------- markdown (tiny subset) ----------

  function inlineMd(text) {
    return text.split(/(`[^`]+`)/g).map((part) => {
      if (part.length > 1 && part.startsWith('`') && part.endsWith('`')) return `<code>${esc(part.slice(1, -1))}</code>`;
      return esc(part)
        .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
        .replace(/(^|[\s(])_([^_]+)_(?=[\s).,!?]|$)/g, '$1<em>$2</em>');
    }).join('');
  }

  function md(src) {
    const out = [];
    const lines = src.split('\n');
    let para = [];
    let list = [];
    const flushPara = () => {
      if (para.length) out.push(`<p>${para.map(inlineMd).join('<br>')}</p>`);
      para = [];
    };
    const flushList = () => {
      if (list.length) out.push(`<ul>${list.map((l) => `<li>${inlineMd(l)}</li>`).join('')}</ul>`);
      list = [];
    };
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const fence = /^\s*```\s*([\w+#.-]*)\s*$/.exec(line);
      if (fence) {
        flushPara();
        flushList();
        const body = [];
        for (i++; i < lines.length && !/^\s*```\s*$/.test(lines[i]); i++) body.push(lines[i]);
        const lang = fence[1] && window.hljs && window.hljs.getLanguage(fence[1]) ? fence[1] : null;
        const label = fence[1] === 'suggestion' ? '<div class="md-label">Suggested change</div>' : '';
        out.push(`${label}<pre class="md-code"><code>${body.map((b) => codeHtml(b, lang)).join('\n')}</code></pre>`);
        continue;
      }
      const item = /^\s*[-*]\s+(.*)$/.exec(line);
      if (item) {
        flushPara();
        list.push(item[1]);
      } else if (!line.trim()) {
        flushPara();
        flushList();
      } else {
        flushList();
        para.push(line);
      }
    }
    flushPara();
    flushList();
    return out.join('');
  }

  // ---------- derived state ----------

  const isDraftOnly = (t) => t.comments.every((c) => c.pending);
  const pendingCount = () => (state ? state.threads.reduce((n, t) => n + t.comments.filter((c) => c.pending).length, 0) : 0);

  function threadsByPath() {
    const map = new Map();
    for (const t of state.threads) {
      if (!map.has(t.path)) map.set(t.path, []);
      map.get(t.path).push(t);
    }
    return map;
  }

  // "Viewed" marks live only in this browser (localStorage), keyed by the file's content before/after the change,
  // so they survive reloads and context/layout changes and drop exactly when the file's content changes.
  const VIEWED_LIMIT = 5000;
  const viewedStorageKey = () => `mr.viewed.v2:${diff.root}`;
  const viewedKey = (file) => `${file.path}\n${file.contentKey}`;

  function viewedMap() {
    try {
      return JSON.parse(localStorage.getItem(viewedStorageKey()) || '{}');
    } catch {
      return {};
    }
  }

  function setViewed(file, viewed) {
    const map = viewedMap();
    if (viewed) map[viewedKey(file)] = Date.now();
    else delete map[viewedKey(file)];
    // Old marks for content that no longer exists are pruned, newest kept.
    const entries = Object.entries(map);
    const kept = entries.length > VIEWED_LIMIT
      ? Object.fromEntries(entries.sort((a, b) => b[1] - a[1]).slice(0, VIEWED_LIMIT))
      : map;
    localStorage.setItem(viewedStorageKey(), JSON.stringify(kept));
    localStorage.removeItem(`mr.viewed:${diff.root}`);
  }

  const isViewed = (file) => Object.hasOwn(viewedMap(), viewedKey(file));

  // Claude's replies already seen in this browser (on screen while the tab was visible), by comment id.
  // On the first visit everything that exists counts as seen; only replies arriving afterwards get a dot.
  const seenStorageKey = () => `mr.seen.v1:${diff.root}`;
  let seenReplies = null;
  const claudeCommentIds = () => state.threads.flatMap((t) => t.comments.filter((c) => c.author === 'claude').map((c) => c.id));

  function seenSet() {
    if (!seenReplies) {
      try {
        const raw = localStorage.getItem(seenStorageKey());
        seenReplies = raw ? new Set(JSON.parse(raw)) : null;
      } catch {
        seenReplies = null;
      }
      if (!seenReplies) {
        seenReplies = new Set(claudeCommentIds());
        saveSeen();
      }
    }
    return seenReplies;
  }

  function saveSeen() {
    const live = new Set(claudeCommentIds());
    localStorage.setItem(seenStorageKey(), JSON.stringify([...seenReplies].filter((id) => live.has(id))));
  }

  function unreadByPath() {
    const seen = seenSet();
    const map = new Map();
    for (const t of state.threads) {
      if (t.status === 'resolved') continue;
      const n = t.comments.filter((c) => c.author === 'claude' && !seen.has(c.id)).length;
      if (n) map.set(t.path, (map.get(t.path) || 0) + n);
    }
    return map;
  }

  const readObserver = new IntersectionObserver((entries) => {
    if (document.hidden) return; // re-observed when the tab becomes visible
    let changed = false;
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      readObserver.unobserve(entry.target);
      const id = entry.target.id.slice('comment-'.length);
      if (!seenSet().has(id)) {
        seenSet().add(id);
        changed = true;
      }
    }
    if (changed) {
      saveSeen();
      renderTree();
    }
  }, { threshold: 0.5 });

  function observeUnread() {
    readObserver.disconnect();
    const seen = seenSet();
    for (const el of document.querySelectorAll('#files .review-comment.author-claude')) {
      if (!seen.has(el.id.slice('comment-'.length))) readObserver.observe(el);
    }
  }
  const lineCount = (file) => file.hunks.reduce((n, hk) => n + hk.lines.length, 0);
  const isLarge = (file) => lineCount(file) > LARGE_DIFF_LINES && !forcedLarge.has(file.path);
  const matchesFilter = (file) => !ui.filter || file.path.toLowerCase().includes(ui.filter.toLowerCase());

  function isCollapsed(file) {
    if (collapsed.has(file.path)) return collapsed.get(file.path);
    return isViewed(file);
  }

  const isAllMode = () => ui.files === 'all';
  const diffFileAt = (path) => diff.files.find((f) => f.path === path) || null;
  const cardKeyFor = (path) => (diffFileAt(path) || (isAllMode() && path === selectedPath) ? path : OTHER_KEY);

  // What a card shows for a path: its diff when it changed, otherwise (All files mode) its whole current content.
  function fileForPath(path) {
    const changed = diffFileAt(path);
    if (changed) return changed;
    if (!isAllMode() || path !== selectedPath) return null;
    if (!browse.has(path)) loadBrowse(path);
    const b = browse.get(path);
    if (!b.file) {
      const lines = b.lines || [];
      b.file = {
        path, oldPath: path, status: 'unchanged', unchanged: true, id: `view-${b.ver}`, contentKey: null,
        additions: 0, deletions: 0, binary: !!b.binary, tooLarge: !!b.tooLarge, loading: !!b.loading, error: b.error || null,
        lineCount: lines.length,
        hunks: lines.length ? [{
          oldStart: 1, oldLines: lines.length, newStart: 1, newLines: lines.length, section: '',
          lines: lines.map((text, i) => ({ t: ' ', o: i + 1, n: i + 1, s: text })),
        }] : [],
      };
    }
    return b.file;
  }

  async function loadBrowse(path) {
    const ver = (browse.get(path)?.ver || 0) + 1;
    if (!browse.has(path)) browse.set(path, { ver, loading: true });
    let entry;
    try {
      const data = await api('GET', `/api/file?path=${encodeURIComponent(path)}`);
      entry = { ver, lines: data.lines, binary: !!data.binary, tooLarge: !!data.tooLarge };
    } catch (err) {
      entry = { ver, error: err.message };
    }
    if (path !== selectedPath) return;
    browse.set(path, entry);
    renderAll({ force: true });
  }

  function selectFile(path) {
    selectedPath = path;
    localStorage.setItem(`mr.selected:${diff.root}`, path);
    for (const key of [...browse.keys()]) browse.delete(key);
    const parts = path.split('/');
    for (let i = 1; i < parts.length; i++) dirOpenAll.set(parts.slice(0, i).join('/'), true);
    if (isAllMode()) {
      renderAll({ force: true });
      window.scrollTo({ top: 0 });
    }
  }

  function editorCardKey(ed) {
    if (ed.kind === 'new') return ed.path;
    const thread = state.threads.find((t) => t.id === ed.threadId);
    if (!thread) return null;
    return cardKeyFor(thread.path);
  }

  function editorsForCard(key) {
    return [...editors.values()].filter((ed) => editorCardKey(ed) === key);
  }

  // ---------- file tree ----------

  function buildTree(files) {
    const root = { name: '', path: '', dirs: new Map(), files: [] };
    for (const file of files) {
      const parts = file.path.split('/');
      let node = root;
      for (const part of parts.slice(0, -1)) {
        if (!node.dirs.has(part)) {
          node.dirs.set(part, { name: part, path: node.path ? `${node.path}/${part}` : part, dirs: new Map(), files: [] });
        }
        node = node.dirs.get(part);
      }
      node.files.push(file);
    }
    // Collapse chains of single-child directories: "Sources/Feature/Profile".
    const compress = (node) => {
      for (const dir of node.dirs.values()) {
        while (!dir.files.length && dir.dirs.size === 1) {
          const [only] = dir.dirs.values();
          dir.name = `${dir.name}/${only.name}`;
          dir.path = only.path;
          dir.dirs = only.dirs;
          dir.files = only.files;
        }
        compress(dir);
      }
    };
    compress(root);
    return root;
  }

  const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  const byName = (a, b) => cmp(a.name, b.name);
  const fileName = (file) => file.path.split('/').pop();

  function treeOrder(node, out = []) {
    for (const dir of [...node.dirs.values()].sort(byName)) treeOrder(dir, out);
    for (const file of node.files.slice().sort((a, b) => cmp(fileName(a), fileName(b)))) out.push(file);
    return out;
  }

  const STATUS = {
    added: ['diff-added', 'Added'],
    deleted: ['diff-removed', 'Deleted'],
    renamed: ['diff-renamed', 'Renamed'],
    modified: ['diff-modified', 'Modified'],
  };

  function statusIcon(file) {
    const [name, title] = STATUS[file.status] || STATUS.modified;
    const wrap = h('span', { class: `status-icon status-${file.status}`, title }, icon(name));
    return wrap;
  }

  function isDirOpen(dir) {
    if (ui.filter) return true;
    if (!isAllMode()) return !collapsedDirs.has(dir.path);
    return dirOpenAll.has(dir.path) ? dirOpenAll.get(dir.path) : hotDirs.has(dir.path);
  }

  function renderTreeNode(node, depth, byPath) {
    const items = [];
    for (const dir of [...node.dirs.values()].sort(byName)) {
      const open = isDirOpen(dir);
      // Closed folders are not built at all: the whole directory can hold many thousands of files.
      let children = null;
      if (ui.filter) {
        children = renderTreeNode(dir, depth + 1, byPath);
        if (!children.length) continue;
      } else if (open) {
        children = renderTreeNode(dir, depth + 1, byPath);
      }
      items.push(h('li', { class: 'tree-item', role: 'treeitem', 'aria-expanded': String(open) },
        h('div', { class: 'tree-row', style: `--depth:${depth}`, dataset: { action: 'toggle-dir', dir: dir.path }, title: dir.path },
          h('span', { class: 'tree-chevron' }, icon(open ? 'chevron-down' : 'chevron-right')),
          h('span', { class: 'tree-icon dir' }, icon('file-directory-fill')),
          h('span', { class: 'tree-label' }, dir.name),
          !open && [...unreadPaths.keys()].some((p) => p.startsWith(`${dir.path}/`))
            && h('span', { class: 'tree-unread', title: 'Unread replies from Claude inside' })),
        open && h('ul', { class: 'tree-group', role: 'group', style: `--depth:${depth}` }, children)));
    }
    const files = node.files.filter(matchesFilter)
      .sort((a, b) => cmp(fileName(a), fileName(b)));
    for (const file of files) {
      const open = (byPath.get(file.path) || []).filter((t) => t.status !== 'resolved').length;
      const viewed = !file.unchanged && isViewed(file);
      const active = isAllMode() ? file.path === selectedPath : file.path === activePath;
      items.push(h('li', { class: 'tree-item', role: 'treeitem' },
        h('a', {
          class: `tree-row tree-file${active ? ' active' : ''}${viewed ? ' viewed' : ''}${file.unchanged ? ' unchanged' : ''}`,
          style: `--depth:${depth}`, href: file.unchanged ? '#' : `#file-${file.id}`, title: file.path,
          dataset: { action: 'jump', path: file.path },
        },
        h('span', { class: 'tree-chevron' }),
        h('span', { class: 'tree-icon' }, icon('file')),
        h('span', { class: 'tree-label' }, fileName(file)),
        unreadPaths.has(file.path) && h('span', { class: 'tree-unread', title: plural(unreadPaths.get(file.path), 'unread reply from Claude', 'unread replies from Claude') }),
        open > 0 && h('span', { class: 'tree-comments', title: `${plural(open, 'open conversation')}` }, icon('comment'), open),
        viewed && h('span', { class: 'tree-viewed', title: 'Viewed' }, icon('check')),
        !file.unchanged && statusIcon(file))));
    }
    return items;
  }

  // All files mode: every file of the directory; changed ones keep their diff entry (status, viewed mark).
  function treeEntries() {
    if (!isAllMode() || !allFiles) return diff.files;
    const known = new Set(diff.files.flatMap((f) => [f.path, f.oldPath]));
    return [...diff.files, ...allFiles.files.filter((p) => !known.has(p)).map((p) => ({ path: p, unchanged: true }))];
  }

  function renderTree() {
    const byPath = threadsByPath();
    const diffTree = buildTree(diff.files);
    orderedFiles = treeOrder(diffTree);
    const tree = isAllMode() ? buildTree(treeEntries()) : diffTree;
    unreadPaths = unreadByPath();
    hotDirs = new Set();
    for (const p of [...diff.files.map((f) => f.path), ...byPath.keys()]) {
      const parts = p.split('/');
      for (let i = 1; i < parts.length; i++) hotDirs.add(parts.slice(0, i).join('/'));
    }
    $('#tree').replaceChildren(...renderTreeNode(tree, 0, byPath));
    $('#tree-filter').placeholder = isAllMode() ? 'Filter files' : 'Filter changed files';
    const note = $('#tree-note');
    note.replaceChildren(...(diff.skipped.length
      ? [`Skipped ${plural(diff.skipped.length, 'untracked file')}:`, ...diff.skipped.slice(0, 10).map((s) => h('div', null, s.path))]
      : []));
  }

  // ---------- rendering: threads ----------

  function avatar(author) {
    return h('span', { class: `avatar avatar-${author}`, title: author === 'claude' ? 'Claude' : 'You' }, author === 'claude' ? '✻' : 'Y');
  }

  // A comment box is a chat input: one textarea, send it to Claude now or park it in the batch.
  function editorBox(ed) {
    const textarea = h('textarea', {
      class: 'form-control comment-textarea',
      rows: ed.kind === 'edit' ? Math.max(3, ed.text.split('\n').length) : 3,
      placeholder: ed.kind === 'reply' ? 'Reply to Claude…' : 'Message Claude about this code…',
      dataset: { editor: ed.key },
    });
    textarea.value = ed.text;
    const s = ed.side === 'old' ? 'L' : 'R';
    const label = ed.kind === 'new'
      ? (ed.startLine === ed.line ? `Line ${s}${ed.line}` : `Lines ${s}${ed.startLine}–${s}${ed.line}`)
      : ed.kind === 'reply' ? 'Reply' : 'Edit batched comment';
    const head = h('div', { class: 'comment-form-head' },
      h('strong', null, label),
      ed.kind === 'new' && h('span', { class: 'color-fg-muted' }, 'Shift+click another line to select a range'),
      h('span', { class: 'spacer' }),
      h('button', { class: 'btn-octicon comment-form-close', title: 'Discard (Esc)', dataset: { action: 'cancel', editor: ed.key } }, icon('x')));
    const actions = ed.kind === 'edit'
      ? [
        h('span', { class: 'form-hint' }, '⌘⏎ save'),
        h('button', { class: 'btn btn-sm btn-primary', dataset: { action: 'save-edit', editor: ed.key } }, 'Save'),
      ]
      : [
        h('span', { class: 'form-hint' }, '⌘⏎ send now · ⌘⇧⏎ add to batch'),
        h('button', { class: 'btn btn-sm', dataset: { action: 'add-review', editor: ed.key }, title: 'Keep it and send together with the rest of the batch' }, 'Add to batch'),
        h('button', { class: 'btn btn-sm btn-primary', dataset: { action: 'submit-now', editor: ed.key }, title: 'Send this comment to Claude right away' }, 'Send now'),
      ];
    return h('div', { class: `comment-form comment-form-${ed.kind}`, dataset: { editor: ed.key } },
      head, textarea, h('div', { class: 'form-actions' }, actions));
  }

  function renderComment(c, thread, index) {
    const editKey = `edit|${c.id}`;
    const editing = editors.get(editKey);
    return h('div', { class: `review-comment author-${c.author}${c.pending ? ' is-pending' : ''}`, id: `comment-${c.id}` },
      avatar(c.author),
      h('div', { class: 'review-comment-main' },
        h('div', { class: 'review-comment-head' },
          h('strong', { class: 'author' }, c.author === 'claude' ? 'Claude' : 'You'),
          timeEl(c.createdAt),
          h('span', { class: 'spacer' }),
          c.pending && h('span', { class: 'Label Label--attention' }, 'Pending'),
          c.author === 'claude' && h('span', { class: 'Label' }, 'AI'),
          index === 0 && h('span', { class: 'Label thread-id', title: 'Thread id used by Claude' }, thread.id),
          // Only comments still waiting in the batch can change; sent ones are final.
          c.pending && c.author === 'user' && !editing && h('span', { class: 'comment-actions' },
            h('button', { class: 'btn-link', dataset: { action: 'edit', comment: c.id } }, 'Edit'),
            h('button', { class: 'btn-link danger', dataset: { action: 'delete', comment: c.id } }, 'Delete'))),
        editing ? editorBox(editing) : h('div', { class: 'review-comment-body markdown-body', html: md(c.body) })));
  }

  function renderSnippet(t, lang) {
    if (!t.snippet || !t.snippet.length) return null;
    const lo = t.origStartLine ?? t.startLine;
    const hi = t.origLine ?? t.line;
    return h('table', { class: 'snippet' }, h('tbody', null, t.snippet.map((r) => h('tr', {
      class: r.n >= lo && r.n <= hi ? 'is-target' : '',
    }, h('td', { class: 'snippet-num' }, r.n), h('td', { class: 'snippet-code', html: codeHtml(r.s, lang) || ' ' })))));
  }

  function lineRef(t) {
    const s = t.side === 'old' ? 'L' : 'R';
    return t.startLine === t.line ? `line ${s}${t.line}` : `lines ${s}${t.startLine} to ${s}${t.line}`;
  }

  function renderThread(t, { withSnippet = false, showPath = true, lang = null } = {}) {
    const resolved = t.status === 'resolved';
    const draft = isDraftOnly(t);
    const expanded = !resolved || showResolved.has(t.id);
    const replyKey = `reply|${t.id}`;
    const reply = editors.get(replyKey);

    const resolvedBar = resolved && h('div', { class: 'thread-resolved-bar' },
      icon('check-circle'),
      h('span', null, h('strong', null, 'You'), ' marked this conversation as resolved.'),
      h('span', { class: 'spacer' }),
      h('button', { class: 'btn btn-sm', dataset: { action: 'toggle-resolved', thread: t.id } }, expanded ? 'Hide resolved' : 'Show resolved'));

    if (!expanded) return h('div', { class: 'review-thread is-resolved is-collapsed', id: `thread-${t.id}` }, resolvedBar);

    // Outdated / out-of-diff conversations get a file header and the original code, like GitHub does.
    const head = withSnippet
      ? h('div', { class: 'review-thread-head' },
        showPath && h('span', { class: 'thread-path' }, t.path),
        t.outdated && h('span', { class: 'Label Label--attention', title: 'The code changed after this comment' }, 'Outdated'))
      : null;
    const range = t.startLine !== t.line || withSnippet
      ? h('div', { class: 'review-thread-range' }, `Comment on ${lineRef(t)}`)
      : null;

    return h('div', { class: `review-thread${resolved ? ' is-resolved' : ''}${t.outdated ? ' is-outdated' : ''}`, id: `thread-${t.id}` },
      resolvedBar,
      head,
      withSnippet && renderSnippet(t, lang),
      range,
      h('div', { class: 'review-thread-comments' }, t.comments.map((c, i) => renderComment(c, t, i))),
      h('div', { class: 'review-thread-reply' },
        reply
          ? editorBox(reply)
          : h('div', { class: 'reply-row' },
            avatar('user'),
            h('button', { class: 'reply-placeholder', dataset: { action: 'reply', thread: t.id } }, 'Reply…'))),
      !draft && h('div', { class: `review-thread-resolve${t.resolveSuggested && !resolved ? ' is-suggested' : ''}` },
        t.resolveSuggested && !resolved && h('span', { class: 'resolve-suggestion' },
          icon('check-circle'), 'Claude suggests resolving this conversation'),
        h('button', {
          class: `btn btn-sm${t.resolveSuggested && !resolved ? ' btn-primary' : ''}`,
          dataset: { action: 'resolve', thread: t.id, value: resolved ? '0' : '1' },
        }, resolved ? 'Unresolve conversation' : 'Resolve conversation')));
  }

  // ---------- rendering: diff tables ----------

  function indexBy(items, keyOf) {
    const map = new Map();
    for (const item of items) {
      const key = keyOf(item);
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(item);
    }
    return map;
  }

  function lineCtx(file, threads) {
    const newEditors = [...editors.values()].filter((ed) => ed.kind === 'new' && ed.path === file.path);
    return {
      file,
      lang: langFor(file.path),
      // Threads stay on their line even when it was edited (outdated); only lost ones go under the file.
      threads: indexBy(threads.filter((t) => !t.detached), (t) => `${t.side}:${t.line}`),
      editors: indexBy(newEditors, (ed) => `${ed.side}:${ed.line}`),
      newEditors,
      placed: new Set(),
    };
  }

  function take(ctx, key) {
    const threads = ctx.threads.get(key) || [];
    for (const t of threads) ctx.placed.add(t.id);
    return { threads, editors: ctx.editors.get(key) || [], lang: ctx.lang };
  }

  function isSelected(ctx, side, no) {
    return no !== null && ctx.newEditors.some((ed) => ed.side === side && no >= ed.startLine && no <= ed.line);
  }

  const lineKind = (ln) => (ln.t === '+' ? 'addition' : ln.t === '-' ? 'deletion' : 'context');

  function numCell(no, kind, selected) {
    return h('td', { class: `blob-num blob-num-${kind}${no === null ? ' empty-cell' : ''}${selected ? ' selected-line' : ''}`, 'data-line-number': no ?? '' });
  }

  function codeCell(ctx, ln, side, no, kind, selected) {
    return h('td', { class: `blob-code blob-code-${kind}${selected ? ' selected-line' : ''}` },
      no !== null && h('button', {
        class: 'add-line-comment', title: 'Add a comment to this line (Shift+click to select a range)',
        dataset: { action: 'add', side, line: no },
      }, icon('plus')),
      h('span', { class: 'blob-code-inner', 'data-marker': ln.t === ' ' ? ' ' : ln.t, html: codeHtml(ln.s, ctx.lang) || ' ' }),
      ln.noNewline && h('span', { class: 'no-newline', title: 'No newline at end of file' }, icon('no-entry')));
  }

  function attachments(items) {
    // An outdated thread on its line shows the code as it was when commented.
    return [items.threads.map((t) => renderThread(t, { withSnippet: !!t.outdated, showPath: false, lang: items.lang })), items.editors.map(editorBox)];
  }

  const hunkLabel = (hk) => `@@ -${hk.oldStart},${hk.oldLines} +${hk.newStart},${hk.newLines} @@ ${hk.section}`;
  const EXPAND_STEP = 20;

  // ---------- expandable context (GitHub's directional expanders) ----------

  function expandState(file) {
    let st = expansions.get(file.path);
    if (!st || st.id !== file.id) {
      st = { id: file.id, gaps: new Map(), lines: null };
      expansions.set(file.path, st);
    }
    return st;
  }

  const canExpand = (file) => !file.unchanged && !file.binary && file.status !== 'deleted' && Number.isInteger(file.lineCount) && file.hunks.length > 0;

  // Unchanged new-side ranges hidden before each hunk and after the last one.
  function gapsOf(file) {
    const gaps = [];
    let newEnd = 0;
    let oldEnd = 0;
    file.hunks.forEach((hk, i) => {
      const gapNewEnd = hk.newLines === 0 ? hk.newStart : hk.newStart - 1;
      const gapOldEnd = hk.oldLines === 0 ? hk.oldStart : hk.oldStart - 1;
      gaps.push({ index: i, start: newEnd + 1, end: gapNewEnd, delta: gapOldEnd - gapNewEnd, leading: i === 0 });
      newEnd = hk.newLines === 0 ? hk.newStart : hk.newStart + hk.newLines - 1;
      oldEnd = hk.oldLines === 0 ? hk.oldStart : hk.oldStart + hk.oldLines - 1;
    });
    gaps.push({ index: file.hunks.length, start: newEnd + 1, end: file.lineCount, delta: oldEnd - newEnd, trailing: true });
    return gaps;
  }

  // Flat list of what a diff table shows: lines and hunk/expander rows.
  function buildItems(file) {
    const items = [];
    const expandable = canExpand(file);
    const gaps = expandable ? gapsOf(file) : null;
    const st = expandState(file);
    const contextLine = (gap, n) => ({ t: ' ', n, o: n + gap.delta, s: st.lines ? st.lines[n - 1] ?? '' : '' });

    const pushGap = (gap, hunk) => {
      if (!gap) {
        if (hunk) items.push({ kind: 'hunk', text: hunkLabel(hunk), buttons: [] });
        return;
      }
      const size = Math.max(0, gap.end - gap.start + 1);
      const shown = st.gaps.get(gap.index) || { top: 0, bottom: 0 };
      const top = Math.min(shown.top, size);
      const bottom = Math.min(shown.bottom, size - top);
      const remaining = size - top - bottom;
      for (let n = gap.start; n < gap.start + top; n++) items.push({ kind: 'line', ln: contextLine(gap, n) });
      if (remaining > 0 || (gap.leading && size === 0)) {
        let buttons = [];
        if (remaining > 0) {
          if (gap.leading) buttons = ['up'];
          else if (gap.trailing) buttons = ['down'];
          else buttons = remaining <= EXPAND_STEP ? ['all'] : ['down', 'up'];
        }
        items.push({ kind: 'hunk', text: hunk ? hunkLabel(hunk) : '', buttons, gap: gap.index });
      }
      for (let n = gap.end - bottom + 1; n <= gap.end; n++) items.push({ kind: 'line', ln: contextLine(gap, n) });
    };

    file.hunks.forEach((hunk, i) => {
      pushGap(gaps && gaps[i], hunk);
      for (const ln of hunk.lines) items.push({ kind: 'line', ln });
    });
    if (gaps) pushGap(gaps[gaps.length - 1], null);
    return items;
  }

  const EXPANDERS = {
    up: ['fold-up', 'Expand up'],
    down: ['fold-down', 'Expand down'],
    all: ['unfold', 'Expand all'],
  };

  function expanderCell(item, colspan) {
    return h('td', { class: `blob-num blob-num-expandable${item.buttons.length ? '' : ' is-static'}`, colspan },
      item.buttons.map((dir) => h('button', {
        class: `directional-expander${item.buttons.length === 1 ? ' single-expander' : ''}`,
        title: EXPANDERS[dir][1], 'aria-label': EXPANDERS[dir][1],
        dataset: { action: 'expand', dir, gap: item.gap },
      }, icon(EXPANDERS[dir][0]))));
  }

  function unifiedTable(ctx, items) {
    const tbody = h('tbody');
    for (const item of items) {
      if (item.kind === 'hunk') {
        tbody.append(h('tr', { class: `blob-expandable${item.buttons.length > 1 ? ' is-double' : ''}` },
          expanderCell(item, 2), h('td', { class: 'blob-code blob-code-hunk' }, item.text)));
        continue;
      }
      const { ln } = item;
      const side = ln.t === '-' ? 'old' : 'new';
      const no = side === 'old' ? ln.o : ln.n;
      const kind = lineKind(ln);
      const selected = isSelected(ctx, 'new', ln.n) || isSelected(ctx, 'old', ln.o);
      tbody.append(h('tr', { class: 'blob-line' },
        numCell(ln.o, kind, selected), numCell(ln.n, kind, selected), codeCell(ctx, ln, side, no, kind, selected)));
      const keys = ln.t === '-' ? [`old:${ln.o}`] : ln.t === '+' ? [`new:${ln.n}`] : [`new:${ln.n}`, `old:${ln.o}`];
      const found = { threads: [], editors: [] };
      for (const key of keys) {
        const got = take(ctx, key);
        found.threads.push(...got.threads);
        found.editors.push(...got.editors);
      }
      if (found.threads.length || found.editors.length) {
        tbody.append(h('tr', { class: 'inline-comments' }, h('td', { class: 'line-comments', colspan: 3 }, attachments(found))));
      }
    }
    return h('table', { class: 'diff-table unified' },
      h('colgroup', null, h('col', { class: 'col-num' }), h('col', { class: 'col-num' }), h('col')), tbody);
  }

  function pairLines(lines) {
    const rows = [];
    for (let i = 0; i < lines.length;) {
      if (lines[i].t === ' ') {
        rows.push([lines[i], lines[i]]);
        i++;
        continue;
      }
      const dels = [];
      const adds = [];
      while (i < lines.length && lines[i].t === '-') dels.push(lines[i++]);
      while (i < lines.length && lines[i].t === '+') adds.push(lines[i++]);
      for (let k = 0; k < Math.max(dels.length, adds.length); k++) rows.push([dels[k] || null, adds[k] || null]);
    }
    return rows;
  }

  function splitHalf(ctx, ln, side) {
    if (!ln) return [h('td', { class: 'blob-num empty-cell' }), h('td', { class: 'blob-code empty-cell' })];
    const no = side === 'old' ? ln.o : ln.n;
    const kind = lineKind(ln);
    const selected = isSelected(ctx, side, no);
    return [numCell(no, kind, selected), codeCell(ctx, ln, side, no, kind, selected)];
  }

  function splitTable(ctx, items) {
    const tbody = h('tbody');
    const flush = (run) => {
      for (const [left, right] of pairLines(run)) {
        tbody.append(h('tr', { class: 'blob-line' }, splitHalf(ctx, left, 'old'), splitHalf(ctx, right, 'new')));
        const l = left ? take(ctx, `old:${left.o}`) : { threads: [], editors: [] };
        const r = right ? take(ctx, `new:${right.n}`) : { threads: [], editors: [] };
        if (l.threads.length || l.editors.length || r.threads.length || r.editors.length) {
          tbody.append(h('tr', { class: 'inline-comments' },
            h('td', { colspan: 2, class: `line-comments half${l.threads.length || l.editors.length ? '' : ' empty-cell'}` }, attachments(l)),
            h('td', { colspan: 2, class: `line-comments half${r.threads.length || r.editors.length ? '' : ' empty-cell'}` }, attachments(r))));
        }
      }
    };
    let run = [];
    for (const item of items) {
      if (item.kind === 'line') {
        run.push(item.ln);
        continue;
      }
      flush(run);
      run = [];
      tbody.append(h('tr', { class: `blob-expandable${item.buttons.length > 1 ? ' is-double' : ''}` },
        expanderCell(item, 1), h('td', { class: 'blob-code blob-code-hunk', colspan: 3 }, item.text)));
    }
    flush(run);
    return h('table', { class: 'diff-table split' },
      h('colgroup', null, h('col', { class: 'col-num' }), h('col'), h('col', { class: 'col-num' }), h('col')), tbody);
  }

  // A whole unchanged file (All files mode): one line-number column, comments on any line.
  function browseTable(ctx, items) {
    const tbody = h('tbody');
    for (const { ln } of items) {
      if (!ln) continue;
      const selected = isSelected(ctx, 'new', ln.n);
      tbody.append(h('tr', { class: 'blob-line' }, numCell(ln.n, 'context', selected), codeCell(ctx, ln, 'new', ln.n, 'context', selected)));
      const a = take(ctx, `new:${ln.n}`);
      const b = take(ctx, `old:${ln.o}`);
      const found = { threads: [...a.threads, ...b.threads], editors: [...a.editors, ...b.editors] };
      if (found.threads.length || found.editors.length) {
        tbody.append(h('tr', { class: 'inline-comments' }, h('td', { class: 'line-comments', colspan: 2 }, attachments(found))));
      }
    }
    return h('table', { class: 'diff-table unified browse' }, h('colgroup', null, h('col', { class: 'col-num' }), h('col')), tbody);
  }

  async function ensureLines(file) {
    const st = expandState(file);
    if (!st.lines) st.lines = (await api('GET', `/api/file?path=${encodeURIComponent(file.path)}`)).lines;
    return st;
  }

  async function expandGap(file, gapIndex, dir) {
    try {
      const st = await ensureLines(file);
      const shown = st.gaps.get(gapIndex) || { top: 0, bottom: 0 };
      if (dir === 'up') shown.bottom += EXPAND_STEP;
      else if (dir === 'down') shown.top += EXPAND_STEP;
      else shown.top = Number.MAX_SAFE_INTEGER;
      st.gaps.set(gapIndex, shown);
      renderAll({ force: true });
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  const isFullyExpanded = (file) => {
    const st = expansions.get(file.path);
    return !!st && st.id === file.id && st.gaps.size > 0 && [...st.gaps.values()].every((g) => g.top === Number.MAX_SAFE_INTEGER);
  };

  async function toggleExpandAll(file) {
    try {
      const st = await ensureLines(file);
      if (isFullyExpanded(file)) {
        st.gaps.clear();
      } else {
        for (const gap of gapsOf(file)) st.gaps.set(gap.index, { top: Number.MAX_SAFE_INTEGER, bottom: 0 });
      }
      renderAll({ force: true });
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  function diffstat(add, del) {
    const total = add + del;
    const blocks = Math.min(5, total);
    const green = total ? Math.round((add / total) * blocks) : 0;
    const red = blocks - green;
    const spans = [];
    for (let i = 0; i < 5; i++) {
      const cls = i < green ? 'added' : i < green + red ? 'deleted' : 'neutral';
      spans.push(h('span', { class: `diffstat-block-${cls}` }));
    }
    return h('span', { class: 'diffstat', title: `${plural(add, 'addition')} & ${plural(del, 'deletion')}` }, spans);
  }

  function renderCard(file, threads) {
    const collapsedNow = isCollapsed(file);
    const viewed = isViewed(file);
    const openThreads = threads.filter((t) => t.status !== 'resolved').length;
    const header = h('div', { class: 'file-header' },
      h('button', { class: 'btn-octicon file-toggle', dataset: { action: 'toggle-file' }, title: collapsedNow ? 'Expand file' : 'Collapse file' },
        icon(collapsedNow ? 'chevron-right' : 'chevron-down')),
      canExpand(file) && !collapsedNow && h('button', {
        class: 'btn-octicon file-expand', dataset: { action: 'expand-file' },
        title: isFullyExpanded(file) ? 'Collapse expanded lines' : 'Expand all lines',
      }, icon(isFullyExpanded(file) ? 'fold' : 'unfold')),
      !file.unchanged && h('span', { class: 'file-changes' }, file.additions + file.deletions),
      !file.unchanged && diffstat(file.additions, file.deletions),
      h('span', { class: 'file-info' },
        h('a', { class: 'file-path', href: `#file-${file.id}`, title: file.path },
          file.status === 'renamed' && file.oldPath !== file.path ? `${file.oldPath} → ${file.path}` : file.path),
        h('button', { class: 'btn-octicon copy', dataset: { action: 'copy-path' }, title: 'Copy file path' }, icon('copy'))),
      file.status !== 'modified' && STATUS[file.status] && h('span', { class: `Label Label--${file.status}` }, STATUS[file.status][1]),
      h('span', { class: 'spacer' }),
      openThreads > 0 && h('span', { class: 'file-comments', title: plural(openThreads, 'open conversation') }, icon('comment'), openThreads),
      !file.unchanged && h('label', { class: `viewed-toggle${viewed ? ' is-viewed' : ''}` },
        h('input', { type: 'checkbox', dataset: { action: 'viewed' }, checked: viewed }), 'Viewed'));

    const card = h('section', {
      class: `file${collapsedNow ? ' is-collapsed' : ''}`, dataset: { path: file.path }, id: `file-${file.id}`,
      hidden: !isAllMode() && !matchesFilter(file),
    }, h('div', { class: 'file-header-sticky' }, header));
    if (collapsedNow) return card;

    const ctx = lineCtx(file, threads);
    let body;
    if (file.unchanged && (file.loading || file.error || file.tooLarge)) {
      body = h('div', { class: 'file-note' }, file.loading ? 'Loading…' : file.error || 'File is too large to show.');
    } else if (file.binary) {
      body = h('div', { class: 'file-note' }, 'Binary file not shown.');
    } else if (!file.hunks.length && file.unchanged) {
      body = h('div', { class: 'file-note' }, 'Empty file.');
    } else if (!file.hunks.length) {
      body = h('div', { class: 'file-note' }, file.oldMode && file.newMode
        ? `File mode changed from ${file.oldMode} to ${file.newMode}.`
        : file.status === 'renamed' ? 'File renamed without changes.' : 'No content changes.');
    } else if (isLarge(file)) {
      body = h('div', { class: 'file-note load-diff' },
        h('button', { class: 'btn-link', dataset: { action: 'show-large' } }, file.unchanged ? 'Load file' : 'Load diff'),
        h('div', null, `Large ${file.unchanged ? 'files' : 'diffs'} are not rendered by default (${lineCount(file)} lines).`));
    } else {
      const items = buildItems(file);
      if (file.unchanged) body = browseTable(ctx, items);
      else body = ui.view === 'split' ? splitTable(ctx, items) : unifiedTable(ctx, items);
    }
    card.append(h('div', { class: 'file-body' }, body));

    const rest = threads.filter((t) => !ctx.placed.has(t.id));
    if (rest.length) {
      card.append(h('div', { class: 'file-leftovers' },
        h('div', { class: 'file-leftovers-title' }, 'Conversations outside the visible diff (outdated or beyond the context)'),
        rest.map((t) => renderThread(t, { withSnippet: true, lang: ctx.lang }))));
    }
    return card;
  }

  function renderOtherCard(threads) {
    return h('section', { class: 'file other', dataset: { path: OTHER_KEY } },
      h('div', { class: 'file-header-sticky' }, h('div', { class: 'file-header' },
        h('span', { class: 'file-info' }, 'Conversations on files that are not in the diff'),
        h('span', { class: 'spacer' }),
        h('button', {
          class: 'btn btn-sm btn-danger', dataset: { action: 'clear-other' },
          title: 'Delete these conversations for good',
        }, `Clear ${plural(threads.length, 'conversation')}`))),
      h('div', { class: 'file-leftovers' }, threads.map((t) => renderThread(t, { withSnippet: true, lang: langFor(t.path) }))));
  }

  // ---------- rendering: page ----------

  function cardSig(key, file, threads) {
    const eds = editorsForCard(key).map((ed) => [ed.key, ed.startLine, ed.line]);
    const resolvedOpen = threads.filter((t) => showResolved.has(t.id)).map((t) => t.id);
    const fileState = file
      ? [file.id, isCollapsed(file), isViewed(file), forcedLarge.has(file.path), matchesFilter(file),
        expansions.has(file.path) ? [...expansions.get(file.path).gaps] : null, !!expansions.get(file.path)?.lines,
        file.unchanged ? [file.loading, file.error, file.binary, file.tooLarge, file.lineCount] : null]
      : null;
    return JSON.stringify([ui.view, fileState, threads, eds, eds.length ? pendingCount() > 0 : null, resolvedOpen]);
  }

  function captureFocus(el) {
    const active = document.activeElement;
    if (!el || !active || active.tagName !== 'TEXTAREA' || !el.contains(active) || !active.dataset.editor) return null;
    return { key: active.dataset.editor, start: active.selectionStart, end: active.selectionEnd };
  }

  function restoreFocus(el, focus) {
    const key = focusKey || (focus && focus.key);
    if (!key) return;
    const ta = el.querySelector(`textarea[data-editor="${CSS.escape(key)}"]`);
    if (!ta || ta.hidden) return;
    ta.focus({ preventScroll: !focusKey });
    if (focus && focus.key === key) ta.setSelectionRange(focus.start, focus.end);
    else ta.setSelectionRange(ta.value.length, ta.value.length);
    autoGrow(ta);
    if (focusKey === key) {
      ta.scrollIntoView({ block: 'nearest' });
      focusKey = null;
    }
  }

  function renderFiles(force) {
    const main = $('#files');
    const byPath = threadsByPath();
    let wanted;
    if (isAllMode()) {
      wanted = selectedPath ? [{ key: selectedPath, file: fileForPath(selectedPath), threads: byPath.get(selectedPath) || [] }] : [];
    } else {
      const inDiff = new Set(diff.files.map((f) => f.path));
      wanted = orderedFiles.map((file) => ({ key: file.path, file, threads: byPath.get(file.path) || [] }));
      const others = state.threads.filter((t) => !inDiff.has(t.path));
      if (others.length) wanted.push({ key: OTHER_KEY, file: null, threads: others });
    }

    const seen = new Set();
    let prev = null;
    for (const item of wanted) {
      const sig = cardSig(item.key, item.file, item.threads);
      let entry = cards.get(item.key);
      if (!entry || entry.sig !== sig) {
        const busy = entry && entry.el.contains(document.activeElement) && document.activeElement.tagName === 'TEXTAREA';
        if (busy && !force) {
          deferred = true;
        } else {
          const focus = captureFocus(entry && entry.el);
          const el = item.file ? renderCard(item.file, item.threads) : renderOtherCard(item.threads);
          if (entry) entry.el.replaceWith(el);
          entry = { sig, el };
          cards.set(item.key, entry);
          restoreFocus(el, focus);
        }
      }
      const ref = prev ? prev.nextSibling : main.firstChild;
      if (entry.el !== ref) main.insertBefore(entry.el, ref);
      prev = entry.el;
      seen.add(item.key);
    }
    for (const [key, entry] of cards) {
      if (!seen.has(key)) {
        entry.el.remove();
        cards.delete(key);
      }
    }
    const empty = $('#empty-state');
    if (!wanted.length) {
      const [title, text] = isAllMode() ? ['No file selected', 'Pick a file in the tree.'] : ['No changes', 'There is nothing to review.'];
      const el = h('div', { id: 'empty-state', class: 'blankslate' }, h('h3', null, title), h('p', null, text));
      if (empty) empty.replaceWith(el);
      else main.append(el);
    } else if (empty) {
      empty.remove();
    }
  }

  function listenerStatus() {
    const waiter = state.waiter || {};
    const undelivered = state.reviews.filter((r) => !r.delivered);
    const last = state.reviews[state.reviews.length - 1];
    if (waiter.alive) {
      return ['open', 'Claude is listening', 'Submitted reviews reach Claude immediately'];
    }
    if (undelivered.length) {
      return ['waiting', 'Review waiting for Claude', 'Claude is not listening right now; it will pick the review up on the next `meatreview wait`'];
    }
    if (last && last.deliveredAt && Date.now() - Date.parse(last.deliveredAt) < 30 * 60 * 1000) {
      return ['working', `Claude is working on ${last.id}`, 'Claude picked up the review and is addressing it'];
    }
    return ['idle', 'Claude is not listening', 'Ask Claude to run `meatreview wait` (meatreview skill)'];
  }

  function renderHeader() {
    $('#branch-name').textContent = diff.branch || `HEAD detached at ${(diff.head || '').slice(0, 7)}`;
    $('#repo-path').textContent = diff.root;
    $('#repo-path').title = diff.root;
    document.title = `${unseen ? `(${unseen}) ` : ''}${diff.branch || 'HEAD'} · ${diff.name}`;

    const [cls, text, title] = listenerStatus();
    const status = $('#listener');
    status.className = `claude-status is-${cls}`;
    status.title = title;
    status.replaceChildren(h('span', { class: 'claude-status-dot' }), text);

    const add = diff.files.reduce((n, f) => n + f.additions, 0);
    const del = diff.files.reduce((n, f) => n + f.deletions, 0);
    $('#totals').replaceChildren(
      h('span', { class: 'color-fg-muted' }, plural(diff.files.length, 'file')),
      h('span', { class: 'color-fg-success' }, `+${add}`),
      h('span', { class: 'color-fg-danger' }, `−${del}`),
      diffstat(add, del));
  }

  function renderToolbar() {
    // Diff scope: uncommitted changes only, or the whole branch since it left its parent (merge base).
    const parent = diff.defaultBase && diff.defaultBase !== 'HEAD' ? diff.defaultBase : null;
    const whole = diff.base !== 'HEAD';
    let wholeTitle;
    if (parent) {
      const mergeBase = diff.base === parent ? ` (merge base ${diff.baseSha.slice(0, 7)})` : '';
      wholeTitle = `Everything on ${diff.branch || 'HEAD'} since it branched off ${parent}${mergeBase}, plus uncommitted changes`;
    } else if (whole) {
      wholeTitle = `Everything since ${diff.base} (${diff.baseSha.slice(0, 7)}), plus uncommitted changes`;
    } else {
      wholeTitle = `${diff.branch || 'HEAD'} has no parent branch to compare with`;
    }
    const wholeSeg = segment('set-base', '', 'Whole', whole, wholeTitle);
    if (!parent && !whole) wholeSeg.disabled = true;
    $('#base-seg').replaceChildren(
      segment('set-base', 'HEAD', 'Uncommitted', !whole, 'Only uncommitted changes: the working tree against HEAD'),
      wholeSeg);

    const ctxChoices = [[3, '3'], [10, '10'], [30, '30'], [100000, 'All']];
    if (!ctxChoices.some(([v]) => v === ui.ctx)) ctxChoices.splice(3, 0, [ui.ctx, String(ui.ctx)]);
    $('#ctx-seg').replaceChildren(...ctxChoices.map(([value, label]) => segment('set-ctx', value, label, value === ui.ctx,
      value === 100000 ? 'Show whole files' : `${value} unchanged lines around each change`)));

    $('#files-seg').replaceChildren(
      segment('set-files', 'changed', 'Changed', !isAllMode(), 'The changed files, one after another'),
      segment('set-files', 'all', 'All', isAllMode(), 'Every file of the directory; one file at a time'));

    $('#view-seg').replaceChildren(
      segment('view', 'unified', 'Unified', ui.view === 'unified'),
      segment('view', 'split', 'Split', ui.view === 'split'));

    const pending = pendingCount();
    const counter = $('#pending-count');
    counter.hidden = !pending;
    counter.textContent = pending;
    $('#review-button').title = pending
      ? `${plural(pending, 'comment')} waiting in the batch`
      : 'The batch is empty: you can still send a general message';
  }

  function segment(action, value, label, selected, title = null) {
    return h('button', { class: selected ? 'selected' : '', 'aria-pressed': String(selected), title, dataset: { action, value: String(value) } }, label);
  }

  function syncTopOffset() {
    document.documentElement.style.setProperty('--toolbar-h', `${$('#app-bar').offsetHeight}px`);
  }

  // When a card has scrolled away except for its stuck header, the header should look like a collapsed file:
  // rounded on all corners, without the card's own bottom border peeking out below it.
  function updateEndingHeaders() {
    const limit = $('#app-bar').getBoundingClientRect().bottom + STICKY_GAP;
    for (const { el } of cards.values()) {
      const head = el.querySelector(':scope > .file-header-sticky');
      if (!head || el.hidden || el.classList.contains('is-collapsed')) {
        el.classList.remove('is-header-ending', 'is-stuck');
        continue;
      }
      const card = el.getBoundingClientRect();
      if (card.bottom < 0 || card.top > window.innerHeight) {
        el.classList.remove('is-header-ending', 'is-stuck');
        continue;
      }
      const ending = card.top < limit && card.bottom - head.getBoundingClientRect().bottom <= 1.5;
      el.classList.toggle('is-header-ending', ending);
      el.classList.toggle('is-stuck', card.top < limit - 0.5);
    }
  }

  function updateActiveFile() {
    if (isAllMode()) return; // the tree marks the selected file instead
    const top = $('#app-bar').getBoundingClientRect().bottom + STICKY_GAP + 8;
    let current = null;
    for (const file of orderedFiles) {
      const entry = cards.get(file.path);
      if (!entry || entry.el.hidden) continue;
      if (entry.el.getBoundingClientRect().top <= top) current = file.path;
      else break;
    }
    if (!current && orderedFiles.length) current = orderedFiles[0].path;
    if (current === activePath) return;
    activePath = current;
    for (const row of document.querySelectorAll('#tree .tree-file')) {
      row.classList.toggle('active', row.dataset.path === activePath);
    }
  }

  function renderAll({ force = false } = {}) {
    if (!diff || !state) return;
    renderHeader();
    renderToolbar();
    syncTopOffset();
    renderTree();
    renderFiles(force);
    observeUnread();
    updateEndingHeaders();
    updateActiveFile();
  }

  // ---------- data loading ----------

  function currentQuery() {
    const q = new URLSearchParams({ ctx: String(ui.ctx) });
    if (ui.base) q.set('base', ui.base);
    return q;
  }

  async function loadDiff() {
    const q = currentQuery();
    const query = q.toString();
    if (diff && diffQuery === query) q.set('known', diff.hash);
    const data = await api('GET', `/api/diff?${q}`);
    if (data.unchanged) return false;
    diff = data;
    diffQuery = query;
    return true;
  }

  async function loadAllFiles() {
    const data = await api('GET', `/api/files${allFiles ? `?known=${allFiles.hash}` : ''}`);
    if (data.unchanged) return false;
    allFiles = data;
    return true;
  }

  async function setFilesMode(mode) {
    ui.files = mode;
    localStorage.setItem('mr.files', mode);
    if (mode === 'all') {
      try {
        await loadAllFiles();
      } catch (err) {
        toast(err.message, 'error');
      }
      if (!selectedPath) selectedPath = activePath || (orderedFiles[0] && orderedFiles[0].path) || null;
      if (selectedPath) selectFile(selectedPath);
    }
    renderAll({ force: true });
    window.scrollTo({ top: 0 });
  }

  function noticeClaude(next) {
    const ids = [];
    for (const t of next.threads) for (const c of t.comments) if (c.author === 'claude') ids.push([t, c]);
    if (knownClaudeComments === null) {
      knownClaudeComments = new Set(ids.map(([, c]) => c.id));
      return;
    }
    const fresh = ids.filter(([, c]) => !knownClaudeComments.has(c.id));
    for (const [t, c] of fresh) {
      knownClaudeComments.add(c.id);
      toast(`Claude replied in ${t.id} · ${t.path.split('/').pop()}:${t.line}`, 'info', () => scrollToThread(t.id));
    }
    if (fresh.length && document.hidden) unseen += fresh.length;
  }

  async function loadState() {
    const since = state ? `?since=${state.version}` : '';
    const data = await api('GET', `/api/state${since}`);
    if (data.unchanged) {
      const changed = JSON.stringify(data.waiter) !== JSON.stringify(state.waiter);
      state.waiter = data.waiter;
      return changed ? 'waiter' : false;
    }
    noticeClaude(data);
    state = data;
    return true;
  }

  function setBanner(text) {
    const banner = $('#banner');
    banner.hidden = !text;
    banner.textContent = text || '';
  }

  let pollTimer = null;
  async function poll() {
    clearTimeout(pollTimer);
    try {
      const diffChanged = !document.hidden || !diff ? await loadDiff() : false;
      const filesChanged = isAllMode() && !document.hidden ? await loadAllFiles() : false;
      const stateChanged = await loadState();
      setBanner(null);
      if (diffChanged || filesChanged || stateChanged === true) renderAll();
      else if (stateChanged === 'waiter') renderHeader();
    } catch (err) {
      setBanner(`Lost connection to the MeatReviewer server: ${err.message}. Run \`meatreview open\` in the repository.`);
    }
    pollTimer = setTimeout(poll, POLL_MS);
  }

  async function refreshNow() {
    try {
      await loadState();
      renderAll({ force: true });
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  async function scrollToThread(id) {
    const thread = state.threads.find((t) => t.id === id);
    if (thread && isAllMode() && thread.path !== selectedPath) selectFile(thread.path);
    const file = thread && fileForPath(thread.path);
    if (file && isCollapsed(file)) {
      collapsed.set(file.path, false);
      renderAll({ force: true });
    }
    let el = document.getElementById(`thread-${id}`);
    // A file opened just now is still loading its content.
    for (let i = 0; !el && i < 20; i++) {
      await new Promise((r) => setTimeout(r, 100));
      el = document.getElementById(`thread-${id}`);
    }
    if (el) {
      el.scrollIntoView({ block: 'center', behavior: 'smooth' });
      el.classList.add('is-flashing');
      setTimeout(() => el.classList.remove('is-flashing'), 1500);
    }
  }

  function jumpToFile(path) {
    if (isAllMode()) {
      selectFile(path);
      return;
    }
    selectedPath = path;
    const file = diff.files.find((f) => f.path === path);
    if (!file) return;
    const entry = cards.get(path);
    if (!entry) return;
    const top = entry.el.getBoundingClientRect().top + window.scrollY - $('#app-bar').offsetHeight - STICKY_GAP;
    window.scrollTo({ top, behavior: 'auto' });
    history.replaceState(null, '', `${location.pathname}${location.search}#file-${file.id}`);
    activePath = null;
    updateActiveFile();
  }

  // ---------- Claude session dock (mirror of `meatreview claude`, see lib/ptyhost.py) ----------

  const DOCK_HEADER = 33;
  const DOCK_MIN = 120;
  const dock = {
    term: null,
    key: null,
    cols: 0,
    rows: 0,
    alive: false,
    exitCode: null,
    collapsed: true, // every page load starts with the session folded; the height is remembered
    // A skill-only install has no `meatreview claude`, so the panel stays away unless a session shows up anyway.
    available: document.querySelector('meta[name="mr-session-panel"]').content === '1',
    height: Number(localStorage.getItem('mr.dock.height')) || 320,
    follow: true,
    inFlight: false,
    queue: '',
    scrollQueued: false,
  };

  const dockShown = () => dock.available || !!dock.key;

  function dockHeight() {
    if (!dockShown()) return 0;
    return dock.collapsed ? DOCK_HEADER : Math.min(Math.max(dock.height, DOCK_MIN), Math.round(window.innerHeight * 0.85));
  }

  function applyDockLayout() {
    document.documentElement.style.setProperty('--dock-h', `${dockHeight()}px`);
    $('#dock').hidden = !dockShown();
    $('#dock').classList.toggle('is-collapsed', dock.collapsed);
    $('#dock-toggle').replaceChildren(icon(dock.collapsed ? 'chevron-up' : 'chevron-down'));
    fitTerm();
  }

  // GitHub's terminal palettes; the background stays transparent over the page colour.
  function termTheme() {
    const dark = matchMedia('(prefers-color-scheme: dark)').matches;
    const css = getComputedStyle(document.documentElement);
    const fg = css.getPropertyValue('--fgColor-default').trim();
    const common = {
      background: 'rgba(0, 0, 0, 0)', foreground: fg, cursor: fg,
      cursorAccent: css.getPropertyValue('--bgColor-default').trim(),
      selectionBackground: dark ? 'rgba(56, 139, 253, 0.4)' : 'rgba(9, 105, 218, 0.2)',
    };
    return dark
      ? {
        ...common,
        black: '#484f58', red: '#ff7b72', green: '#3fb950', yellow: '#d29922', blue: '#58a6ff', magenta: '#bc8cff', cyan: '#39c5cf', white: '#b1bac4',
        brightBlack: '#6e7681', brightRed: '#ffa198', brightGreen: '#56d364', brightYellow: '#e3b341', brightBlue: '#79c0ff', brightMagenta: '#d2a8ff', brightCyan: '#56d4dd', brightWhite: '#ffffff',
      }
      : {
        ...common,
        black: '#24292f', red: '#cf222e', green: '#116329', yellow: '#4d2d00', blue: '#0969da', magenta: '#8250df', cyan: '#1b7c83', white: '#6e7781',
        brightBlack: '#57606a', brightRed: '#a40e26', brightGreen: '#1a7f37', brightYellow: '#633c01', brightBlue: '#218bff', brightMagenta: '#a475f9', brightCyan: '#3192aa', brightWhite: '#8c959f',
      };
  }

  function ensureTerm() {
    if (dock.term || !window.Terminal) return dock.term;
    dock.term = new window.Terminal({
      cols: 80,
      rows: 24,
      fontFamily: 'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace',
      fontSize: 12,
      scrollback: 10000,
      cursorBlink: true,
      allowProposedApi: true,
      // Transparent: the panel behind it paints the page background, so both are the exact same colour
      // (a WebGL canvas would otherwise render its own background outside the browser's colour management).
      allowTransparency: true,
      theme: termTheme(),
    });
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
      dock.term.options.theme = termTheme();
    });
    dock.term.open($('#term'));
    // GPU renderer: far cheaper than DOM rows for a big, constantly redrawn TUI. Falls back to DOM.
    if (window.WebglAddon && localStorage.getItem('mr.term.renderer') !== 'dom') {
      try {
        const webgl = new window.WebglAddon.WebglAddon();
        webgl.onContextLoss(() => webgl.dispose());
        dock.term.loadAddon(webgl);
      } catch {
        // No WebGL: the DOM renderer stays.
      }
    }
    dock.term.onData((data) => {
      followOnInput();
      sendToClaude(data);
    });
    window.meatreviewDock = dock; // debugging hook (latency probes, console inspection)
    return dock.term;
  }

  // The PTY size is owned by the real terminal; the panel scales its font so those columns fit its width.
  function fitTerm() {
    if (!dock.term || !dock.cols) return;
    const width = $('#dock-body').clientWidth - 16;
    const fontSize = Math.max(8, Math.min(14, Math.floor((width / dock.cols / 0.602) * 2) / 2));
    if (dock.term.options.fontSize !== fontSize) dock.term.options.fontSize = fontSize;
    if (dock.term.cols !== dock.cols || dock.term.rows !== dock.rows) dock.term.resize(dock.cols, dock.rows);
    if (dock.follow) scrollDockToBottom();
  }

  // At most one scroll (and so one layout read) per frame, however many output chunks arrive.
  function queueDockScroll() {
    if (!dock.follow || dock.scrollQueued) return;
    dock.scrollQueued = true;
    requestAnimationFrame(() => {
      dock.scrollQueued = false;
      if (dock.follow) scrollDockToBottom();
    });
  }

  // Keeps the bottom of what Claude has drawn in view: its live area (prompt box and the status line under it)
  // is always the last non-empty rows of the screen. Blank rows under it are not content and stay out of view,
  // and neither does the cursor count: Claude parks it in the prompt or on some empty row below.
  function lastDrawnRow() {
    const buffer = dock.term.buffer.active;
    for (let y = dock.term.rows - 1; y >= 0; y--) {
      const line = buffer.getLine(buffer.viewportY + y);
      if (line && line.translateToString(true).trim()) return y;
    }
    return 0;
  }

  // The panel scroll position that puts the last drawn row (plus a little air) at the bottom edge.
  function dockBottomTarget() {
    const body = $('#dock-body');
    const screen = $('#term .xterm-screen');
    if (!dock.term || !screen || !dock.rows) return Math.max(0, body.scrollHeight - body.clientHeight);
    const lineHeight = screen.offsetHeight / dock.rows;
    const contentBottom = (lastDrawnRow() + 1.5) * lineHeight + 6; // half a line of air under the status line
    return Math.max(0, Math.min(contentBottom - body.clientHeight, body.scrollHeight - body.clientHeight));
  }

  function scrollDockToBottom() {
    $('#dock-body').scrollTop = dockBottomTarget();
  }

  // Typing brings the live area back: the browser would only scroll the hidden input (at the cursor) into view.
  function followOnInput() {
    dock.follow = true;
    requestAnimationFrame(() => {
      dock.follow = true;
      scrollDockToBottom();
    });
  }

  function renderDockStatus() {
    const status = $('#dock-status');
    const hint = $('#dock-hint');
    const hasSession = !!dock.key;
    $('#dock-empty').hidden = hasSession;
    $('#term').hidden = !hasSession;
    if (!hasSession) {
      status.className = 'dock-status is-off';
      status.textContent = 'not connected';
      hint.textContent = 'meatreview claude --continue';
      return;
    }
    status.className = `dock-status ${dock.alive ? 'is-live' : 'is-off'}`;
    status.textContent = dock.alive
      ? `live · ${dock.cols}×${dock.rows}`
      : `exited${dock.exitCode === null || dock.exitCode === undefined ? '' : ` (${dock.exitCode})`}`;
    hint.textContent = dock.alive ? 'Type here to talk to Claude' : 'meatreview claude --continue';
  }

  function sendToClaude(data) {
    if (!dock.alive) {
      toast('No live Claude session: start it with `meatreview claude --continue`', 'error');
      return;
    }
    // Send right away; keys typed while a request is in flight go out together right after it (order kept).
    dock.queue += data;
    if (dock.inFlight) return;
    flushInput();
  }

  async function flushInput() {
    dock.inFlight = true;
    try {
      while (dock.queue) {
        const chunk = dock.queue;
        dock.queue = '';
        await api('POST', '/api/term/input', { data: chunk });
      }
    } catch (err) {
      dock.queue = '';
      toast(err.message, 'error');
    } finally {
      dock.inFlight = false;
    }
  }

  const decodeBase64 = (d) => Uint8Array.from(atob(d), (c) => c.charCodeAt(0));

  function onTermEvent(ev) {
    if (ev.type === 'session') {
      const session = ev.session;
      dock.key = session ? session.key : null;
      dock.alive = !!(session && session.alive);
      dock.exitCode = session ? session.exitCode : null;
      if (session) {
        dock.cols = session.cols;
        dock.rows = session.rows;
        const term = ensureTerm();
        if (term) {
          term.reset();
          dock.follow = true;
          fitTerm();
        }
      }
      renderDockStatus();
      if (!dock.available) applyDockLayout();
    } else if (ev.type === 'out' && ev.key === dock.key && dock.term) {
      dock.term.write(decodeBase64(ev.d), queueDockScroll);
    } else if (ev.type === 'size' && ev.key === dock.key) {
      dock.cols = ev.cols;
      dock.rows = ev.rows;
      fitTerm();
      renderDockStatus();
    } else if (ev.type === 'exit' && ev.key === dock.key) {
      dock.alive = false;
      dock.exitCode = ev.code;
      renderDockStatus();
    }
  }

  async function connectTerm() {
    for (;;) {
      try {
        const res = await fetch('/api/term/stream', { headers: { 'x-mr-token': TOKEN } });
        if (res.status === 403) location.reload();
        if (!res.ok || !res.body) throw new Error(`stream ${res.status}`);
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let nl;
          while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl);
            buf = buf.slice(nl + 1);
            if (line) onTermEvent(JSON.parse(line));
          }
        }
      } catch {
        // Server restarting or gone: retry below.
      }
      dock.alive = false;
      renderDockStatus();
      await new Promise((r) => setTimeout(r, 2000));
    }
  }

  function bindDock() {
    applyDockLayout();
    renderDockStatus();
    const body = $('#dock-body');
    body.addEventListener('scroll', () => {
      // Following while the live area's bottom is in view; blank rows under it do not count as scrolled away.
      dock.follow = body.scrollTop >= dockBottomTarget() - 4;
    });
    $('#dock-header').addEventListener('dblclick', (e) => {
      if (!e.target.closest('button')) toggleDock();
    });
    const resizer = $('#dock-resizer');
    resizer.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      resizer.setPointerCapture(e.pointerId);
      document.body.classList.add('is-resizing-dock');
      const move = (ev) => {
        dock.height = Math.min(Math.max(window.innerHeight - ev.clientY, DOCK_MIN), Math.round(window.innerHeight * 0.85));
        applyDockLayout();
      };
      const up = () => {
        resizer.removeEventListener('pointermove', move);
        resizer.removeEventListener('pointerup', up);
        document.body.classList.remove('is-resizing-dock');
        localStorage.setItem('mr.dock.height', String(dock.height));
      };
      resizer.addEventListener('pointermove', move);
      resizer.addEventListener('pointerup', up);
    });
    window.addEventListener('resize', applyDockLayout);
    connectTerm();
  }

  function toggleDock() {
    dock.collapsed = !dock.collapsed;
    applyDockLayout();
    if (!dock.collapsed && dock.term) dock.term.focus();
  }

  // ---------- actions ----------

  function openNewEditor(file, side, line, extend) {
    const last = lastNewEditorKey && editors.get(lastNewEditorKey);
    if (extend && last && last.path === file.path && last.side === side) {
      editors.delete(last.key);
      last.startLine = Math.min(last.anchor, line);
      last.line = Math.max(last.anchor, line);
      last.key = `new|${file.path}|${side}|${last.line}`;
      editors.set(last.key, last);
      lastNewEditorKey = last.key;
      focusKey = last.key;
      renderAll({ force: true });
      return;
    }
    const key = `new|${file.path}|${side}|${line}`;
    if (!editors.has(key)) {
      editors.set(key, {
        kind: 'new', key, path: file.path, oldPath: file.oldPath, side, line, startLine: line, anchor: line, text: '',
      });
    }
    lastNewEditorKey = key;
    focusKey = key;
    renderAll({ force: true });
  }

  function openEditor(ed) {
    if (!editors.has(ed.key)) editors.set(ed.key, ed);
    focusKey = ed.key;
    renderAll({ force: true });
  }

  function closeEditor(key) {
    editors.delete(key);
    if (lastNewEditorKey === key) lastNewEditorKey = null;
    renderAll({ force: true });
  }

  async function submitEditor(key, submitNow) {
    const ed = editors.get(key);
    if (!ed) return;
    if (!ed.text.trim()) {
      toast('The comment is empty', 'error');
      return;
    }
    try {
      if (ed.kind === 'new') {
        await api('POST', '/api/threads', {
          path: ed.path, oldPath: ed.oldPath, side: ed.side, line: ed.line, startLine: ed.startLine,
          body: ed.text, baseSha: diff.baseSha, submit: submitNow,
        });
      } else if (ed.kind === 'reply') {
        await api('POST', `/api/threads/${ed.threadId}/comments`, { body: ed.text, submit: submitNow });
      } else if (ed.kind === 'edit') {
        await api('PATCH', `/api/comments/${ed.commentId}`, { body: ed.text });
      }
      editors.delete(key);
      if (submitNow) toast('Comment sent to Claude', 'success');
      await refreshNow();
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  async function submitReview() {
    const textarea = $('#review-summary');
    try {
      const { review } = await api('POST', '/api/reviews', { body: textarea.value });
      textarea.value = '';
      localStorage.removeItem(`mr.summary:${diff.root}`);
      $('#review-panel').hidden = true;
      toast(`Batch ${review.id} sent to Claude`, 'success');
      await refreshNow();
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  function setAllCollapsed(value) {
    for (const file of diff.files) collapsed.set(file.path, value);
    renderAll({ force: true });
  }

  async function onClick(e) {
    const target = e.target.closest('[data-action]');
    if (!target) {
      const panel = $('#review-panel');
      if (!panel.hidden && !e.target.closest('.review-anchor')) panel.hidden = true;
      return;
    }
    const action = target.dataset.action;
    if (action === 'viewed') return;
    const card = target.closest('section.file');
    const file = card && fileForPath(card.dataset.path);
    const editorKey = target.dataset.editor;

    switch (action) {
      case 'add':
        if (file) openNewEditor(file, target.dataset.side, Number(target.dataset.line), e.shiftKey);
        break;
      case 'cancel': {
        const ed = editors.get(editorKey);
        if (ed && ed.text.trim() && ed.kind !== 'edit' && !confirm('Discard this comment?')) break;
        closeEditor(editorKey);
        break;
      }
      case 'add-review':
        await submitEditor(editorKey, false);
        break;
      case 'submit-now':
        await submitEditor(editorKey, true);
        break;
      case 'save-edit':
        await submitEditor(editorKey, false);
        break;
      case 'reply':
        openEditor({ kind: 'reply', key: `reply|${target.dataset.thread}`, threadId: target.dataset.thread, text: '' });
        break;
      case 'edit': {
        const id = target.dataset.comment;
        const thread = state.threads.find((t) => t.comments.some((c) => c.id === id));
        const comment = thread.comments.find((c) => c.id === id);
        openEditor({ kind: 'edit', key: `edit|${id}`, commentId: id, threadId: thread.id, text: comment.body });
        break;
      }
      case 'delete':
        if (!confirm('Delete this pending comment?')) break;
        try {
          await api('DELETE', `/api/comments/${target.dataset.comment}`);
          await refreshNow();
        } catch (err) {
          toast(err.message, 'error');
        }
        break;
      case 'clear-other': {
        const inDiff = new Set(diff.files.map((f) => f.path));
        const ids = state.threads.filter((t) => !inDiff.has(t.path)).map((t) => t.id);
        if (!ids.length || !confirm(`Delete ${plural(ids.length, 'conversation')} on files that are not in the diff? This cannot be undone.`)) break;
        try {
          await api('POST', '/api/threads/delete', { ids });
          await refreshNow();
        } catch (err) {
          toast(err.message, 'error');
        }
        break;
      }
      case 'resolve':
        try {
          await api('POST', `/api/threads/${target.dataset.thread}/resolve`, { resolved: target.dataset.value === '1' });
          if (target.dataset.value === '0') showResolved.delete(target.dataset.thread);
          await refreshNow();
        } catch (err) {
          toast(err.message, 'error');
        }
        break;
      case 'toggle-resolved': {
        const id = target.dataset.thread;
        if (showResolved.has(id)) showResolved.delete(id);
        else showResolved.add(id);
        renderAll({ force: true });
        break;
      }
      case 'toggle-file':
        if (file) {
          collapsed.set(file.path, !isCollapsed(file));
          renderAll({ force: true });
        }
        break;
      case 'toggle-dir': {
        const dir = target.dataset.dir;
        if (isAllMode()) dirOpenAll.set(dir, target.closest('li').getAttribute('aria-expanded') !== 'true');
        else if (collapsedDirs.has(dir)) collapsedDirs.delete(dir);
        else collapsedDirs.add(dir);
        renderTree();
        break;
      }
      case 'set-files':
        if (target.dataset.value !== ui.files) await setFilesMode(target.dataset.value);
        break;
      case 'jump':
        e.preventDefault();
        jumpToFile(target.dataset.path);
        break;
      case 'copy-path':
        if (file) {
          await navigator.clipboard.writeText(file.path).catch(() => {});
          toast('Path copied', 'success');
        }
        break;
      case 'expand':
        if (file) await expandGap(file, Number(target.dataset.gap), target.dataset.dir);
        break;
      case 'expand-file':
        if (file) await toggleExpandAll(file);
        break;
      case 'show-large':
        if (file) {
          forcedLarge.add(file.path);
          renderAll({ force: true });
        }
        break;
      case 'set-base':
        if (target.disabled || target.classList.contains('selected')) break;
        ui.base = target.dataset.value;
        reloadDiff();
        break;
      case 'set-ctx':
        ui.ctx = Number(target.dataset.value);
        reloadDiff();
        break;
      case 'view':
        ui.view = target.dataset.value;
        localStorage.setItem('mr.view', ui.view);
        renderAll({ force: true });
        break;
      case 'toggle-dock':
        toggleDock();
        break;
      case 'collapse-all':
        setAllCollapsed(true);
        break;
      case 'expand-all':
        setAllCollapsed(false);
        break;
      case 'review-panel': {
        const panel = $('#review-panel');
        panel.hidden = !panel.hidden;
        if (!panel.hidden) $('#review-summary').focus();
        break;
      }
      case 'submit-review':
        await submitReview();
        break;
      default:
        break;
    }
  }

  function autoGrow(ta) {
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(ta.scrollHeight + 2, 600)}px`;
  }

  function onKeyDown(e) {
    const ta = e.target;
    if (ta.tagName !== 'TEXTAREA') return;
    if (ta.id === 'review-summary') {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        submitReview();
      }
      return;
    }
    const key = ta.dataset.editor;
    const ed = key && editors.get(key);
    if (!ed) return;
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      submitEditor(key, ed.kind !== 'edit' && !e.shiftKey);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      if (!ed.text.trim() || ed.kind === 'edit' || confirm('Discard this comment?')) closeEditor(key);
    }
  }

  function syncUrl() {
    const q = new URLSearchParams();
    if (ui.base) q.set('base', ui.base);
    if (ui.ctx !== 3) q.set('ctx', String(ui.ctx));
    history.replaceState(null, '', `${location.pathname}${q.toString() ? `?${q}` : ''}`);
  }

  async function reloadDiff() {
    syncUrl();
    try {
      await loadDiff();
      renderAll({ force: true });
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  function bind() {
    window.addEventListener('resize', syncTopOffset);
    let scrollQueued = false;
    window.addEventListener('scroll', () => {
      if (scrollQueued) return;
      scrollQueued = true;
      requestAnimationFrame(() => {
        scrollQueued = false;
        updateEndingHeaders();
        updateActiveFile();
      });
    }, { passive: true });
    document.addEventListener('click', onClick);
    document.addEventListener('mousedown', (e) => {
      if (e.shiftKey && e.target.closest('[data-action="add"]')) e.preventDefault();
    });
    document.addEventListener('input', (e) => {
      const ta = e.target;
      if (ta.id === 'review-summary') {
        localStorage.setItem(`mr.summary:${diff.root}`, ta.value);
        return;
      }
      if (ta.id === 'tree-filter') {
        ui.filter = ta.value.trim();
        renderTree();
        renderFiles(true);
        return;
      }
      const ed = ta.dataset && ta.dataset.editor && editors.get(ta.dataset.editor);
      if (ed) {
        ed.text = ta.value;
        autoGrow(ta);
      }
    });
    document.addEventListener('change', (e) => {
      const input = e.target;
      if (input.dataset.action === 'viewed') {
        const card = input.closest('section.file');
        const file = diff.files.find((f) => f.path === card.dataset.path);
        setViewed(file, input.checked);
        collapsed.set(file.path, input.checked);
        renderAll({ force: true });
        const el = cards.get(file.path)?.el;
        if (input.checked && el && el.getBoundingClientRect().top < $('#app-bar').offsetHeight) jumpToFile(file.path);
      }
    });
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('focusout', () => {
      if (!deferred) return;
      setTimeout(() => {
        if (document.activeElement && document.activeElement.dataset && document.activeElement.dataset.editor) return;
        deferred = false;
        renderAll();
      }, 0);
    });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) return;
      unseen = 0;
      if (diff) renderHeader();
      if (state) observeUnread();
      poll();
    });
    // Saved drafts live on the server; only text typed into still-open editors can be lost.
    window.addEventListener('beforeunload', (e) => {
      if ([...editors.values()].some((ed) => ed.text.trim())) e.preventDefault();
    });
    setInterval(refreshTimes, 30000);
  }

  async function init() {
    bind();
    bindDock();
    try {
      await loadDiff();
      await loadState();
      selectedPath = localStorage.getItem(`mr.selected:${diff.root}`) || null;
      if (isAllMode()) await loadAllFiles();
      $('#review-summary').value = localStorage.getItem(`mr.summary:${diff.root}`) || '';
      renderAll({ force: true });
      const hash = location.hash.slice(1);
      const target = hash && diff.files.find((f) => `file-${f.id}` === hash);
      if (target && !isAllMode()) jumpToFile(target.path);
    } catch (err) {
      setBanner(`Failed to load the diff: ${err.message}`);
    }
    pollTimer = setTimeout(poll, POLL_MS);
  }

  init();
})();
