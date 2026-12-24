(() => {
  // Idempotent guard so re-injection updates handler cleanly
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function humanClick(el) {
    if (!el) return;
    el.scrollIntoView({ behavior: 'instant', block: 'center' });
    const rect = el.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const opts = {
      bubbles: true,
      cancelable: true,
      view: window,
      clientX: cx,
      clientY: cy,
    };
    el.dispatchEvent(new PointerEvent('pointerdown', opts));
    el.dispatchEvent(new MouseEvent('mousedown', opts));
    el.dispatchEvent(new PointerEvent('pointerup', opts));
    el.dispatchEvent(new MouseEvent('mouseup', opts));
    el.click();
  }

  async function waitFor(fn, timeoutMs = 10000, intervalMs = 250) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const value = fn();
      if (value) return value;
      await sleep(intervalMs);
    }
    return null;
  }

  /**
   * Page text without group posts and typed captions, so words written by members
   * (or by the user) are never mistaken for a Facebook notice.
   */
  function getNoticeText(root = document.body) {
    let text = (root?.innerText || '').toLowerCase();
    if (!text) return '';
    const userContent = root.querySelectorAll(
      'div[role="feed"], div[role="article"], div[aria-posinset], div[contenteditable="true"]'
    );
    for (const el of Array.from(userContent)) {
      const part = (el.innerText || '').toLowerCase().trim();
      if (part.length >= 8) text = text.split(part).join(' ');
    }
    return text;
  }

  function detectAuthOrCheckpoint() {
    const path = location.pathname.toLowerCase();

    if (path.startsWith('/login') || document.querySelector('#loginform, form[action*="/login"]')) {
      return {
        code: 'NOT_LOGGED_IN',
        message: 'Akun Facebook belum login. Silakan login terlebih dahulu lalu klik Lanjutkan.',
      };
    }

    if (
      path.startsWith('/checkpoint') ||
      path.startsWith('/two_step_verification')
    ) {
      return {
        code: 'CHECKPOINT',
        message: 'Facebook meminta verifikasi keamanan (Checkpoint). Selesaikan secara manual lalu klik Lanjutkan.',
      };
    }

    const bodyText = getNoticeText();
    const blockPhrases = [
      "you're temporarily blocked",
      'anda diblokir sementara',
      'you can’t post right now',
      'anda tidak bisa memposting saat ini',
      'we suspended your account',
      'kami menangguhkan akun anda',
      'confirm your identity',
      'konfirmasi identitas anda',
    ];

    for (const phrase of blockPhrases) {
      if (bodyText.includes(phrase)) {
        return {
          code: 'RATE_LIMITED',
          message: 'Facebook mendeteksi pembatasan/verifikasi sementara. Antrean dijeda demi keamanan akun.',
        };
      }
    }

    return null;
  }

  function findComposerTrigger() {
    const triggerPhrases = [
      'tulis sesuatu',
      'write something',
      'buat postingan publik',
      'create a public post',
      'apa yang anda pikirkan',
      "what's on your mind",
      'mulai diskusi',
      'start a discussion',
      'start discussion',
    ];

    const buttons = Array.from(document.querySelectorAll('div[role="button"], span[role="button"]'));
    for (const btn of buttons) {
      if (!isVisible(btn)) continue;
      // Ignore buttons inside an already-open dialog or header nav
      if (btn.closest('div[role="dialog"]') || btn.closest('div[role="banner"]')) continue;

      const text = (btn.innerText || btn.getAttribute('aria-label') || '').trim().toLowerCase();
      if (!text || text.length > 80) continue;

      if (triggerPhrases.some((phrase) => text.includes(phrase))) {
        return btn;
      }
    }
    return null;
  }

  function isLikelyNotMember() {
    const buttons = Array.from(document.querySelectorAll('div[role="button"], a[role="button"]'));
    for (const btn of buttons) {
      if (!isVisible(btn)) continue;
      const label = (btn.getAttribute('aria-label') || btn.innerText || '').trim().toLowerCase();
      if (label === 'gabung dengan grup' || label === 'gabung grup' || label === 'join group') {
        return true;
      }
    }
    return false;
  }

  function findPostDialog() {
    const dialogs = Array.from(document.querySelectorAll('div[role="dialog"]')).filter(isVisible);
    // Prefer a dialog that contains a textbox and looks like Create Post
    for (const dialog of dialogs) {
      const textbox = dialog.querySelector('div[contenteditable="true"][role="textbox"]');
      if (!textbox || !isVisible(textbox)) continue;

      const headerText = (dialog.innerText || '').slice(0, 260).toLowerCase();
      const hasPostBtn = Boolean(findPostSubmitButton(dialog));
      if (
        hasPostBtn ||
        headerText.includes('buat postingan') ||
        headerText.includes('create post') ||
        headerText.includes('create public post') ||
        headerText.includes('postingan publik')
      ) {
        return { dialog, textbox };
      }
    }

    // Fallback: any visible dialog with a visible contenteditable textbox
    for (const dialog of dialogs) {
      const textbox = dialog.querySelector('div[contenteditable="true"][role="textbox"]');
      if (textbox && isVisible(textbox)) {
        return { dialog, textbox };
      }
    }
    return null;
  }

  function findPostSubmitButton(dialog) {
    if (!dialog) return null;
    const exactLabels = new Set(['posting', 'post', 'kirim', 'submit']);

    // 1. Direct aria-label match
    const ariaCandidates = Array.from(
      dialog.querySelectorAll('div[role="button"][aria-label], button[aria-label]')
    );
    for (const btn of ariaCandidates) {
      if (!isVisible(btn)) continue;
      const aria = (btn.getAttribute('aria-label') || '').trim().toLowerCase();
      if (exactLabels.has(aria)) return btn;
    }

    // 2. Button innerText match
    const allButtons = Array.from(dialog.querySelectorAll('div[role="button"], button'));
    for (const btn of allButtons) {
      if (!isVisible(btn)) continue;
      const txt = (btn.innerText || '').trim().toLowerCase();
      if (exactLabels.has(txt)) return btn;
    }

    return null;
  }

  function isButtonEnabled(btn) {
    if (!btn || !btn.isConnected) return false;
    if (btn.getAttribute('aria-disabled') === 'true') return false;
    if (btn.hasAttribute('disabled')) return false;
    const style = window.getComputedStyle(btn);
    if (style.pointerEvents === 'none') return false;
    return true;
  }

  /** Editor content as plain text: one line per paragraph or line break. */
  function readEditorText(textbox) {
    const readNode = (node) => {
      if (node.nodeType === 3) return node.textContent || '';
      if (node.nodeName === 'BR') {
        // Lexical adds this one only to give an empty line its height
        return node.hasAttribute('data-lexical-managed-linebreak') ? '' : '\n';
      }
      if (node.nodeName === 'IMG') return node.getAttribute('alt') || '';
      return Array.from(node.childNodes || []).map(readNode).join('');
    };
    const paragraphs = Array.from(textbox.querySelectorAll('p'));
    if (paragraphs.length === 0) return textbox.innerText || '';
    return paragraphs.map(readNode).join('\n');
  }

  function hasSameLines(textbox, text) {
    const toLines = (str) => str.replace(/\s+$/, '').split(/\r?\n/).map(normalizeForMatch).join('\n');
    return toLines(readEditorText(textbox)) === toLines(text);
  }

  /** Never publish a caption that ended up cut off or inserted twice. */
  function hasPlausibleLength(textbox, text) {
    const expected = normalizeForMatch(text).length;
    if (expected < 10) return true;
    const actual = normalizeForMatch(readEditorText(textbox)).length;
    return actual >= expected * 0.8 && actual <= expected * 1.5;
  }

  async function insertTextIntoEditor(textbox, text, options = {}) {
    const inserted = await typeTextIntoEditor(textbox, text, options);
    return inserted && hasPlausibleLength(textbox, text);
  }

  async function typeTextIntoEditor(textbox, text, options = {}) {
    if (!text) return true;
    const { isComment = false } = options;

    textbox.scrollIntoView({ behavior: 'instant', block: 'center' });
    humanClick(textbox);
    textbox.focus();
    await sleep(250);

    function placeCaretAtEnd(target) {
      const selection = window.getSelection();
      if (!selection) return;
      const range = document.createRange();
      const paragraphs = target.querySelectorAll('p');
      const anchorTarget = paragraphs.length > 0 ? paragraphs[paragraphs.length - 1] : target;
      range.selectNodeContents(anchorTarget);
      range.collapse(false);
      selection.removeAllRanges();
      selection.addRange(range);
    }

    function hasExpectedText() {
      const currentRaw = normalizeText(textbox.innerText || '');
      if (currentRaw.length === 0) {
        // Pure-emoji comments may render as <img alt="..."> inside Lexical
        return Boolean(textbox.querySelector('img[alt]'));
      }
      const expectedNorm = normalizeForMatch(text);
      if (expectedNorm.length >= 3) {
        const currentNorm = normalizeForMatch(textbox.innerText || '');
        const probe = expectedNorm.slice(0, Math.min(18, expectedNorm.length));
        if (currentNorm.includes(probe)) return true;
      }
      return currentRaw.length >= Math.min(3, normalizeText(text).length);
    }

    function pasteText(value) {
      try {
        const dt = new DataTransfer();
        dt.setData('text/plain', value);
        textbox.dispatchEvent(
          new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })
        );
      } catch {
        // Ignore and try fallback below
      }
    }

    placeCaretAtEnd(textbox);

    // Multi-line text: paste line by line with soft line breaks. Pasting it in one go makes
    // a rich-text Lexical editor turn every newline into a paragraph (double spacing).
    const textLines = text.split(/\r?\n/);
    if (textLines.length > 1) {
      for (let i = 0; i < textLines.length; i++) {
        if (textLines[i]) pasteText(textLines[i]);
        if (i < textLines.length - 1) {
          textbox.dispatchEvent(
            new InputEvent('beforeinput', {
              bubbles: true,
              cancelable: true,
              inputType: 'insertLineBreak',
            })
          );
        }
        await sleep(25);
      }
      await sleep(300);
      if (hasSameLines(textbox, text)) return true;

      // Layout differs: select everything so the paste below replaces it
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(textbox);
      selection?.removeAllRanges();
      selection?.addRange(range);
      await sleep(150);
    }

    // Paste in one go (single line, or fallback)
    pasteText(text);

    await sleep(450);
    if (hasExpectedText()) {
      return true;
    }

    // Fallback strategy 1: execCommand insertText line-by-line
    textbox.focus();
    placeCaretAtEnd(textbox);
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (lines[i]) {
        document.execCommand('insertText', false, lines[i]);
      }
      if (i < lines.length - 1) {
        if (isComment) {
          // Never send insertParagraph inside comment boxes — Enter submits comments!
          const lbEvent = new InputEvent('beforeinput', {
            bubbles: true,
            cancelable: true,
            inputType: 'insertLineBreak',
          });
          textbox.dispatchEvent(lbEvent);
          if (!lbEvent.defaultPrevented) {
            document.execCommand('insertLineBreak', false, null);
          }
        } else {
          const brEvent = new InputEvent('beforeinput', {
            bubbles: true,
            cancelable: true,
            inputType: 'insertParagraph',
          });
          textbox.dispatchEvent(brEvent);
          if (!brEvent.defaultPrevented) {
            document.execCommand('insertLineBreak', false, null);
          }
        }
      }
      await sleep(30);
    }

    await sleep(350);
    if (hasExpectedText()) {
      return true;
    }

    // Fallback strategy 2: direct beforeinput insertText (for Lexical listeners ignoring execCommand)
    textbox.focus();
    placeCaretAtEnd(textbox);
    for (let i = 0; i < lines.length; i++) {
      if (lines[i]) {
        textbox.dispatchEvent(
          new InputEvent('beforeinput', {
            bubbles: true,
            cancelable: true,
            inputType: 'insertText',
            data: lines[i],
          })
        );
      }
      if (i < lines.length - 1) {
        textbox.dispatchEvent(
          new InputEvent('beforeinput', {
            bubbles: true,
            cancelable: true,
            inputType: isComment ? 'insertLineBreak' : 'insertParagraph',
          })
        );
      }
      await sleep(30);
    }

    await sleep(350);
    return hasExpectedText();
  }

  async function dataUrlToFile(img) {
    const res = await fetch(img.dataUrl);
    const blob = await res.blob();
    return new File([blob], img.name || 'photo.png', {
      type: img.type || blob.type || 'image/png',
      lastModified: Date.now(),
    });
  }

  function findFileInput(dialog) {
    const inside = Array.from(dialog.querySelectorAll('input[type="file"]'));
    const imageInput = inside.find((inp) => (inp.getAttribute('accept') || '').includes('image'));
    if (imageInput) return imageInput;
    if (inside.length > 0) return inside[0];
    return null;
  }

  function findPhotoToolbarButton(dialog) {
    const photoPhrases = ['foto/video', 'photo/video', 'foto', 'photo'];
    const buttons = Array.from(dialog.querySelectorAll('div[role="button"], button'));
    for (const btn of buttons) {
      if (!isVisible(btn)) continue;
      const aria = (btn.getAttribute('aria-label') || '').trim().toLowerCase();
      const txt = (btn.innerText || '').trim().toLowerCase();
      if (photoPhrases.some((p) => aria === p || aria.includes(p) || txt === p)) {
        return btn;
      }
    }
    return null;
  }

  async function attachImages(dialog, images) {
    if (!images || images.length === 0) return { ok: true };

    let fileInput = findFileInput(dialog);
    if (!fileInput) {
      const photoBtn = findPhotoToolbarButton(dialog);
      if (photoBtn) {
        humanClick(photoBtn);
        fileInput = await waitFor(() => findFileInput(dialog), 5000, 200);
      }
    }

    if (!fileInput) {
      return {
        ok: false,
        code: 'UPLOAD_FAILED',
        message: 'Input unggah foto tidak ditemukan di kotak posting grup ini.',
      };
    }

    const dt = new DataTransfer();
    for (const img of images) {
      const file = await dataUrlToFile(img);
      dt.items.add(file);
    }

    // Snapshot existing blob/scontent images count before upload
    const beforePreviewCount = dialog.querySelectorAll('img[src^="blob:"], img[src*="scontent"]').length;

    fileInput.files = dt.files;
    fileInput.dispatchEvent(new Event('input', { bubbles: true }));
    fileInput.dispatchEvent(new Event('change', { bubbles: true }));

    // Wait for previews to appear & submit button to be enabled
    const uploaded = await waitFor(() => {
      const previews = dialog.querySelectorAll('img[src^="blob:"], img[src*="scontent"]').length;
      const postBtn = findPostSubmitButton(dialog);
      return previews > beforePreviewCount && postBtn && isButtonEnabled(postBtn);
    }, 28000, 350);

    if (!uploaded) {
      // Even if preview count detection missed, check if submit button became enabled
      const postBtn = findPostSubmitButton(dialog);
      if (!postBtn || !isButtonEnabled(postBtn)) {
        return {
          ok: false,
          code: 'UPLOAD_FAILED',
          message: 'Unggah gambar melewati batas waktu (timeout). Coba ukuran gambar lebih kecil.',
        };
      }
    }

    await sleep(800);
    return { ok: true };
  }

  const PENDING_APPROVAL_PHRASES = [
    'pending approval',
    'menunggu persetujuan',
    'submitted to group admins',
    'dikirim ke admin grup',
    'terima kasih atas postingan anda',
    'thanks for your post',
    'your post is pending',
    'postingan anda tertunda',
    'postingan tertunda',
    'menunggu tinjauan',
    'sedang ditinjau',
    'under review',
    'perlu disetujui',
    'needs admin approval',
    'your post has been submitted',
    'postingan anda telah dikirim',
    'waiting for admin',
  ];

  const POST_SUCCESS_PHRASES = [
    'postingan anda telah dibagikan',
    'your post has been shared',
    'postingan berhasil',
    'post shared',
    'posting juga ke grup lain',
    'post to more groups',
    'bagikan ke grup lain',
    'share to more groups',
  ];

  const DIALOG_ERROR_PHRASES = [
    'tidak dapat memposting',
    'gagal memposting',
    "couldn't post",
    'could not post',
    'postingan anda melanggar',
    'goes against our community standards',
    'violates our community standards',
    'terjadi kesalahan saat memposting',
  ];

  function getToastAndAlertText() {
    const nodes = Array.from(
      document.querySelectorAll('div[role="alert"], div[role="status"], div[data-pagelet*="Toast"]')
    ).filter(isVisible);
    return nodes.map((n) => (n.innerText || '').toLowerCase()).join(' ');
  }

  function detectPendingApprovalToast(dialog = null, hadPendingBefore = false) {
    const toastText = getToastAndAlertText();
    if (PENDING_APPROVAL_PHRASES.some((p) => toastText.includes(p))) {
      return true;
    }

    if (dialog && dialog.isConnected && isVisible(dialog)) {
      const dialogText = getNoticeText(dialog);
      if (PENDING_APPROVAL_PHRASES.some((p) => dialogText.includes(p))) {
        return true;
      }
    }

    if (!hadPendingBefore) {
      const bodyText = getNoticeText();
      if (PENDING_APPROVAL_PHRASES.some((p) => bodyText.includes(p))) {
        return true;
      }
    }

    return false;
  }

  function detectPostSuccessSignal(dialog = null, textbox = null) {
    const toastText = getToastAndAlertText();
    if (POST_SUCCESS_PHRASES.some((p) => toastText.includes(p))) {
      return true;
    }
    const textboxGone = !textbox || !textbox.isConnected || !isVisible(textbox);
    if (textboxGone && dialog && dialog.isConnected && isVisible(dialog)) {
      const dialogText = (dialog.innerText || '').toLowerCase();
      if (POST_SUCCESS_PHRASES.some((p) => dialogText.includes(p))) {
        return true;
      }
    }
    return false;
  }

  function detectDialogPostError(dialog) {
    const dialogOpen = dialog && dialog.isConnected && isVisible(dialog);
    const noticeText = `${getToastAndAlertText()} ${dialogOpen ? getNoticeText(dialog) : ''}`;
    const matched = DIALOG_ERROR_PHRASES.find((p) => noticeText.includes(p));
    if (!matched) return null;
    return {
      code: 'FB_POST_ERROR',
      message: 'Facebook menampilkan pesan gagal memposting. Periksa tab Facebook untuk detailnya.',
    };
  }

  function isDialogSubmitting(dialog) {
    if (!dialog || !dialog.isConnected || !isVisible(dialog)) return false;
    if (dialog.querySelector('[role="progressbar"], [aria-busy="true"]')) return true;
    const text = (dialog.innerText || '').toLowerCase();
    return /\b(memposting|posting\.\.\.|mengunggah|uploading)\b/.test(text);
  }

  function normalizeText(str) {
    return String(str || '')
      .replace(/[\u200B-\u200D\uFEFF]/g, '')
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .trim();
  }

  function normalizeForMatch(str) {
    return String(str || '')
      .replace(/[\u200B-\u200D\uFEFF]/g, '')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim();
  }

  function normalizeCandidatePostUrl(rawHref) {
    if (!rawHref || typeof rawHref !== 'string') return null;
    const trimmed = rawHref.trim();
    if (!trimmed || trimmed === '#' || trimmed.startsWith('javascript:')) return null;

    let parsed;
    try {
      parsed = new URL(trimmed, location.origin);
    } catch {
      return null;
    }

    if (!parsed.hostname.toLowerCase().includes('facebook.com')) return null;
    if (parsed.searchParams.has('comment_id') || parsed.searchParams.has('reply_comment_id')) {
      return null;
    }

    const segments = parsed.pathname.split('/').filter(Boolean);
    const groupsIdx = segments.findIndex((s) => s.toLowerCase() === 'groups');
    if (groupsIdx !== -1 && segments[groupsIdx + 1]) {
      const slug = decodeURIComponent(segments[groupsIdx + 1]).trim();
      const kind = (segments[groupsIdx + 2] || '').toLowerCase();
      const postId = segments[groupsIdx + 3] ? decodeURIComponent(segments[groupsIdx + 3]).trim() : '';

      if ((kind === 'posts' || kind === 'permalink') && postId && /^[A-Za-z0-9._-]+$/.test(postId)) {
        return `https://www.facebook.com/groups/${encodeURIComponent(slug)}/${kind}/${encodeURIComponent(postId)}/`;
      }

      const multi = parsed.searchParams.get('multi_permalinks');
      if (multi && /^[A-Za-z0-9._-]+$/.test(multi.trim())) {
        return `https://www.facebook.com/groups/${encodeURIComponent(slug)}/permalink/${encodeURIComponent(multi.trim())}/`;
      }
    }

    if (parsed.pathname.toLowerCase() === '/permalink.php') {
      const storyFbid = parsed.searchParams.get('story_fbid');
      const id = parsed.searchParams.get('id');
      if (storyFbid && id) {
        return `https://www.facebook.com/permalink.php?story_fbid=${encodeURIComponent(storyFbid)}&id=${encodeURIComponent(id)}`;
      }
    }

    return null;
  }

  function extractPostUrlFromArticle(article) {
    if (!article) return null;
    const links = Array.from(article.querySelectorAll('a[href]'));
    for (const a of links) {
      const href = a.getAttribute('href') || a.href;
      const normalized = normalizeCandidatePostUrl(href);
      if (normalized) return normalized;
    }
    return null;
  }

  function findPendingContentUrl() {
    const links = Array.from(document.querySelectorAll('a[href]')).filter(isVisible);
    for (const a of links) {
      const href = a.getAttribute('href') || a.href || '';
      if (/\/groups\/[^/]+\/(my_posted_content|pending_posts)/i.test(href)) {
        try {
          const u = new URL(href, location.origin);
          return `${u.origin}${u.pathname}`;
        } catch {
          // Ignore malformed href
        }
      }
    }
    return null;
  }

  function findToastPostUrl(excludeUrls = null) {
    const containers = Array.from(
      document.querySelectorAll('div[role="alert"], div[role="status"], div[data-pagelet*="Toast"]')
    ).filter(isVisible);
    for (const container of containers) {
      const links = Array.from(container.querySelectorAll('a[href]'));
      for (const a of links) {
        const href = a.getAttribute('href') || a.href;
        const normalized = normalizeCandidatePostUrl(href);
        if (normalized && (!excludeUrls || !excludeUrls.has(normalized))) {
          return normalized;
        }
      }
    }
    return null;
  }

  function isCommentArticle(el) {
    if (!el) return false;
    const aria = normalizeText(el.getAttribute('aria-label') || '');
    if (!aria) return false;
    return (
      /^(komentar|comment|balasan|reply)\b/.test(aria) ||
      aria.includes('komentar oleh') ||
      aria.includes('comment by') ||
      aria.includes('balasan oleh') ||
      aria.includes('reply by')
    );
  }

  function hasPostActionControls(el) {
    if (!el) return false;
    const buttons = Array.from(el.querySelectorAll('div[role="button"], button'));
    for (const btn of buttons) {
      if (!isVisible(btn)) continue;
      const aria = normalizeText(btn.getAttribute('aria-label') || '');
      const txt = normalizeText(btn.innerText || '');
      if (
        aria === 'beri komentar' ||
        aria === 'leave a comment' ||
        aria === 'komentari' ||
        aria === 'komentar' ||
        aria === 'comment' ||
        aria === 'suka' ||
        aria === 'like' ||
        txt === 'komentari' ||
        txt === 'komentar' ||
        txt === 'comment' ||
        txt === 'suka' ||
        txt === 'like'
      ) {
        return true;
      }
    }
    return false;
  }

  function isComposerCard(el) {
    if (!el) return false;
    if (extractPostUrlFromArticle(el)) return false;
    if (hasPostActionControls(el)) return false;
    const txt = normalizeText(el.innerText || '');
    return (
      txt.includes('tulis sesuatu') ||
      txt.includes('write something') ||
      txt.includes('mulai diskusi') ||
      txt.includes('start a discussion')
    );
  }

  function looksLikeFeedPost(el) {
    if (!el || !isVisible(el)) return false;
    if (el.closest('div[role="dialog"]') || el.closest('div[role="banner"]') || el.closest('div[role="navigation"]')) {
      return false;
    }
    if (isCommentArticle(el)) return false;

    const rect = el.getBoundingClientRect();
    if (rect.height < 60 || rect.width < 200) return false;
    if (isComposerCard(el)) return false;

    if (el.hasAttribute('aria-posinset')) return true;
    if (el.getAttribute('role') === 'article') return true;
    if (extractPostUrlFromArticle(el)) return true;
    if (hasPostActionControls(el)) return true;
    if (el.querySelector('[data-ad-rendering-role], [data-ad-preview], div[contenteditable="true"][role="textbox"]')) {
      return true;
    }
    return false;
  }

  function getTopLevelArticles(limit = 16) {
    const rawCandidates = [];
    const seen = new Set();

    const addCandidate = (el) => {
      if (!el || seen.has(el)) return;
      if (!looksLikeFeedPost(el)) return;
      seen.add(el);
      rawCandidates.push(el);
    };

    // 1. Modern Facebook Group feeds: direct children of div[role="feed"] and aria-posinset units
    const feeds = Array.from(document.querySelectorAll('div[role="feed"]')).filter(
      (f) => isVisible(f) && !f.closest('div[role="dialog"]')
    );
    for (const feed of feeds) {
      for (const child of Array.from(feed.children)) {
        const innerPosinsets = Array.from(child.querySelectorAll('div[aria-posinset]')).filter(
          (p) => !p.parentElement?.closest('div[aria-posinset]') && looksLikeFeedPost(p)
        );
        if (innerPosinsets.length > 0) {
          innerPosinsets.forEach(addCandidate);
        } else {
          addCandidate(child);
        }
      }
    }

    // 2. Any aria-posinset posts outside explicit role="feed"
    const posinsets = Array.from(document.querySelectorAll('div[aria-posinset]'));
    for (const el of posinsets) {
      if (el.parentElement && el.parentElement.closest('div[aria-posinset]')) continue;
      addCandidate(el);
    }

    // 3. Classic div[role="article"] top-level posts (excluding nested comment articles)
    const articles = Array.from(document.querySelectorAll('div[role="article"]'));
    for (const el of articles) {
      if (el.parentElement && el.parentElement.closest('div[role="article"]')) continue;
      addCandidate(el);
    }

    // Deduplicate ancestor/descendant wrappers: prefer the tightest valid post container
    // that still has post actions or a comment box (so we don't keep both wrapper and inner post)
    const deduped = rawCandidates.filter((el) => {
      const hasTighterPostDescendant = rawCandidates.some((other) => {
        if (other === el || !el.contains(other)) return false;
        return hasPostActionControls(other) || Boolean(extractPostUrlFromArticle(other));
      });
      return !hasTighterPostDescendant;
    });

    // Sort in document/visual top-to-bottom order
    deduped.sort((a, b) => {
      const topDiff = a.getBoundingClientRect().top - b.getBoundingClientRect().top;
      if (Math.abs(topDiff) > 4) return topDiff;
      return 0;
    });

    return deduped.slice(0, limit);
  }

  function findPermalinkPostContainer() {
    const main = document.querySelector('div[role="main"]') || document.body;
    const articles = Array.from(main.querySelectorAll('div[role="article"]')).filter(
      (el) =>
        isVisible(el) &&
        !el.closest('div[role="dialog"]') &&
        !isCommentArticle(el) &&
        !(el.parentElement && el.parentElement.closest('div[role="article"]'))
    );
    if (articles.length > 0) {
      const withControls = articles.find((a) => hasPostActionControls(a) || findCommentTextboxInContainer(a));
      return withControls || articles[0];
    }

    // Fallback on permalink pages without role="article"
    const commentBoxes = Array.from(
      main.querySelectorAll('div[contenteditable="true"][role="textbox"]')
    ).filter(isVisible);
    if (commentBoxes.length > 0) {
      return commentBoxes[0].closest('div[role="main"]') || main;
    }

    return hasPostActionControls(main) ? main : null;
  }

  function captureFeedSnapshot() {
    const topArticles = getTopLevelArticles(16);
    const elements = new Set(topArticles);
    const urls = new Set();
    const heads = new Set();

    for (const article of topArticles) {
      const postUrl = extractPostUrlFromArticle(article);
      if (postUrl) urls.add(postUrl);
      const head = normalizeForMatch(article.innerText || '').slice(0, 120);
      if (head) heads.add(head);
    }

    const bodyText = getNoticeText();
    const hadPendingPhrase = PENDING_APPROVAL_PHRASES.some((p) => bodyText.includes(p));

    return {
      elements,
      urls,
      heads,
      hadPendingPhrase,
    };
  }

  function getMatchLines(postedText) {
    return String(postedText || '')
      .split(/\r?\n/)
      .map((l) => normalizeForMatch(l))
      .filter((l) => l.length >= 4)
      .slice(0, 4);
  }

  /** Very short or empty captions cannot be told apart from other members' posts. */
  function isIdentifiableText(postedText) {
    return getMatchLines(postedText).reduce((sum, l) => sum + l.length, 0) >= 10;
  }

  /** True only when enough of the caption appears in the (normalized) post text. */
  function matchesPostedText(matchText, postedText) {
    if (!isIdentifiableText(postedText)) return false;
    let matched = 0;
    let total = 0;
    for (const line of getMatchLines(postedText)) {
      const probe = line.slice(0, 48).trim();
      const shortProbe = line.slice(0, 22).trim();
      total += probe.length;
      if (matchText.includes(probe)) matched += probe.length;
      else if (matchText.includes(shortProbe)) matched += shortProbe.length;
    }
    return matched >= Math.min(20, total);
  }

  function isFreshArticle(article, headerSlice, fullText) {
    const freshTimeRegex =
      /\b(baru saja|just now|beberapa detik|seconds ago|1\s*mnt|1\s*min|1m|2\s*mnt|2\s*min|2m|detik)\b/i;
    if (freshTimeRegex.test(headerSlice) || freshTimeRegex.test(fullText.slice(0, 380))) {
      return true;
    }
    // Check aria-labels on permalink/timestamp elements (Facebook often keeps clean aria-labels even when obfuscating visible text)
    const labeled = Array.from(article.querySelectorAll('a[aria-label], span[aria-label]')).slice(0, 12);
    for (const node of labeled) {
      const aria = normalizeText(node.getAttribute('aria-label') || '');
      if (aria && freshTimeRegex.test(aria)) return true;
    }
    return false;
  }

  /**
   * Find the user's own new post. With a recognizable caption the text must match, so
   * another member's fresh post is never picked. Without one, a result is only a hint
   * that something new appeared: never comment on it or store its URL.
   */
  function findNewlyPublishedPost(postedText, beforeSnapshot = null, maxCandidates = 16) {
    const canIdentify = isIdentifiableText(postedText);
    if (!canIdentify && !beforeSnapshot) return null;

    const candidates = getTopLevelArticles(maxCandidates);
    if (candidates.length === 0) return null;

    const pinnedRegex = /(postingan disematkan|pinned post|disematkan|unggulan|featured)/i;

    let bestArticle = null;
    let bestScore = -999;

    candidates.forEach((article, idx) => {
      const rawText = normalizeText(article.innerText || '');
      const matchText = normalizeForMatch(article.innerText || '');
      const headerSlice = rawText.slice(0, 240);
      const headKey = matchText.slice(0, 120);
      const postUrl = extractPostUrlFromArticle(article);

      let isExistingDom = false;
      if (beforeSnapshot?.elements) {
        if (beforeSnapshot.elements.has(article)) {
          isExistingDom = true;
        } else {
          for (const oldEl of beforeSnapshot.elements) {
            if (oldEl && oldEl.isConnected && (oldEl.contains(article) || article.contains(oldEl))) {
              isExistingDom = true;
              break;
            }
          }
        }
      }

      const isExistingFingerprint = Boolean(
        beforeSnapshot &&
          (postUrl
            ? beforeSnapshot.urls.has(postUrl)
            : headKey && headKey.length >= 12 && beforeSnapshot.heads.has(headKey))
      );
      const isExistingFromBefore = isExistingDom || isExistingFingerprint;
      const isNewArticle = Boolean(beforeSnapshot && !isExistingFromBefore);

      let score = maxCandidates - idx;
      const matchesSnippet = matchesPostedText(matchText, postedText);
      if (canIdentify && !matchesSnippet) return;
      // An older post with the same caption is not the one just submitted
      if (canIdentify && isExistingFromBefore) return;
      const isFresh = isFreshArticle(article, headerSlice, rawText);
      const isPinned = pinnedRegex.test(headerSlice);

      if (matchesSnippet) score += 110;
      if (isFresh) score += 45;
      if (isNewArticle) score += idx <= 3 ? 65 : 45;
      if (isExistingFromBefore && !matchesSnippet) score -= 140;
      if (isPinned && !matchesSnippet) score -= 85;

      // When comparing against a pre-submit snapshot, accept:
      // 1) Text snippet match (even if emoji-stripped), OR
      // 2) Brand-new non-pinned DOM post appearing near the top of the feed (handles image-only posts & obfuscated FB timestamps)
      if (beforeSnapshot && !matchesSnippet) {
        const strongNewTopPost = isNewArticle && !isPinned && (isFresh || idx <= 3);
        if (!strongNewTopPost) {
          return;
        }
      }

      if (score > bestScore) {
        bestScore = score;
        bestArticle = article;
      }
    });

    return bestScore >= 40 ? bestArticle : null;
  }

  const COMMENT_TRIGGER_EXCLUDE = [
    'dengan',
    'with',
    'sebagai',
    ' as ',
    'lihat',
    'view',
    'semua',
    'all',
    'tampilkan',
    'show',
    'sembunyikan',
    'hide',
    'suka',
    'like',
    'bagikan',
    'share',
    'stiker',
    'sticker',
    'gif',
    'avatar',
    'emoji',
    'foto',
    'photo',
    'video',
  ];

  const COMMENT_SUBMIT_EXCLUDE = [
    'dengan',
    'with',
    'sebagai',
    ' as ',
    'stiker',
    'sticker',
    'gif',
    'avatar',
    'emoji',
    'foto',
    'photo',
    'video',
    'kamera',
    'camera',
    'lampir',
    'attach',
    'switch',
    'ganti',
    'tutup',
    'close',
    'batal',
    'cancel',
    'suka',
    'like',
    'bagikan',
    'share',
    'edit',
    'hapus',
    'delete',
  ];

  function isLikelyCommentTextbox(el) {
    if (!el || !isVisible(el)) return false;
    if (!el.matches || !el.matches('div[contenteditable="true"][role="textbox"], div[contenteditable="true"]')) {
      return false;
    }
    // Exclude main Create Post composer dialog
    const dlg = el.closest('div[role="dialog"]');
    if (dlg) {
      const head = normalizeText((dlg.innerText || '').slice(0, 180));
      if (
        head.startsWith('buat postingan') ||
        head.startsWith('create post') ||
        head.startsWith('create public post')
      ) {
        return false;
      }
    }
    return true;
  }

  function findCommentTextboxInContainer(container) {
    if (!container || !container.isConnected) return null;
    const boxes = Array.from(
      container.querySelectorAll('div[contenteditable="true"][role="textbox"]')
    ).filter(isLikelyCommentTextbox);
    if (boxes.length === 0) return null;

    // Prefer textbox whose aria-label explicitly mentions comment/komentar
    const labeled = boxes.filter((b) => {
      const aria = normalizeText(b.getAttribute('aria-label') || '');
      return (
        aria.includes('komentar') ||
        aria.includes('comment') ||
        aria.includes('balas') ||
        aria.includes('reply')
      );
    });
    const list = labeled.length > 0 ? labeled : boxes;
    return list[list.length - 1];
  }

  function findCommentTextboxAnywhere(article, beforeDialogs = new Set(), beforeBoxes = new Set()) {
    // 1. Check any newly opened modal dialog (Facebook desktop opens a post dialog on Comment click!)
    const visibleDialogs = Array.from(document.querySelectorAll('div[role="dialog"]')).filter(isVisible);
    for (let i = visibleDialogs.length - 1; i >= 0; i--) {
      const dlg = visibleDialogs[i];
      if (!beforeDialogs.has(dlg)) {
        const box = findCommentTextboxInContainer(dlg);
        if (box) {
          return { commentBox: box, scope: dlg, openedDialog: dlg };
        }
      }
    }

    // 2. Check inline inside the article itself
    if (article && article.isConnected) {
      const inlineBox = findCommentTextboxInContainer(article);
      if (inlineBox) {
        return { commentBox: inlineBox, scope: article, openedDialog: null };
      }
    }

    // 3. Check document.activeElement or its closest contenteditable textbox (handles focus inside child <p>)
    const active = document.activeElement;
    if (active && active.closest) {
      const activeBox = active.closest('div[contenteditable="true"][role="textbox"]');
      if (activeBox && isLikelyCommentTextbox(activeBox)) {
        const dlg = activeBox.closest('div[role="dialog"]');
        return {
          commentBox: activeBox,
          scope: dlg || article || activeBox.closest('form') || document.body,
          openedDialog: dlg && !beforeDialogs.has(dlg) ? dlg : null,
        };
      }
    }

    // 4. Check any newly visible comment-labeled textbox on the page
    const allBoxes = Array.from(
      document.querySelectorAll('div[contenteditable="true"][role="textbox"]')
    ).filter(isLikelyCommentTextbox);
    for (let i = allBoxes.length - 1; i >= 0; i--) {
      const box = allBoxes[i];
      if (beforeBoxes.has(box)) continue;
      const aria = normalizeText(box.getAttribute('aria-label') || '');
      if (aria.includes('komentar') || aria.includes('comment')) {
        const dlg = box.closest('div[role="dialog"]');
        return {
          commentBox: box,
          scope: dlg || article || box.closest('form') || document.body,
          openedDialog: dlg && !beforeDialogs.has(dlg) ? dlg : null,
        };
      }
    }

    return null;
  }

  function findCommentTriggerInArticle(container) {
    if (!container || !container.isConnected) return null;
    const exactOrPrefixPhrases = [
      'beri komentar',
      'komentari',
      'komentar',
      'tulis komentar',
      'tulis komentar publik',
      'leave a comment',
      'write a comment',
      'write a public comment',
      'comment',
    ];

    const buttons = Array.from(container.querySelectorAll('div[role="button"], button'));
    let fallbackBtn = null;

    for (const btn of buttons) {
      if (!isVisible(btn)) continue;
      const aria = normalizeText(btn.getAttribute('aria-label') || '');
      const txt = normalizeText(btn.innerText || '');
      const combined = `${aria} ${txt}`.trim();
      if (!combined || combined.length > 60) continue;
      if (COMMENT_TRIGGER_EXCLUDE.some((ex) => combined.includes(ex))) continue;
      // Skip comment count indicators like "5 komentar" / "2 comments"
      if (/^\d+\s*(komentar|comments?)\b/.test(txt)) continue;

      // Highest priority: exact match on aria-label or text (e.g. "Beri komentar", "Leave a comment", "Komentari", "Comment")
      if (
        exactOrPrefixPhrases.some(
          (p) => aria === p || txt === p || aria.startsWith(`${p}...`) || txt.startsWith(`${p}...`)
        )
      ) {
        return btn;
      }

      if (
        !fallbackBtn &&
        exactOrPrefixPhrases.some((p) => aria.startsWith(p) || txt.startsWith(p))
      ) {
        fallbackBtn = btn;
      }
    }

    return fallbackBtn;
  }

  function findCommentComposerContainer(commentBox) {
    if (!commentBox) return null;
    const form = commentBox.closest('form');
    if (form) return form;

    // Walk up ancestors (up to 8 levels) to find the composer wrapper holding the submit button
    let node = commentBox.parentElement;
    let best = commentBox.parentElement;
    for (let depth = 0; depth < 8 && node && node !== document.body; depth++) {
      if (
        node.getAttribute('role') === 'feed' ||
        node.getAttribute('role') === 'main' ||
        node.getAttribute('role') === 'article'
      ) {
        break;
      }
      if (node.querySelector('#focused-state-composer-submit, button[type="submit"]')) {
        return node;
      }
      const btnCount = node.querySelectorAll('div[role="button"][aria-label], button[aria-label]').length;
      if (btnCount >= 2) {
        best = node;
      }
      if (node.getAttribute('role') === 'dialog') {
        break;
      }
      node = node.parentElement;
    }
    return best;
  }

  function findCommentSubmitButton(commentBox) {
    const container = findCommentComposerContainer(commentBox);
    if (!container) return null;

    // 1. Facebook's dedicated submit wrapper/button ID
    const focusedSubmit = container.querySelector('#focused-state-composer-submit');
    if (focusedSubmit) {
      const candidate =
        focusedSubmit.matches('div[role="button"], button')
          ? focusedSubmit
          : focusedSubmit.querySelector('div[role="button"], button') || focusedSubmit;
      if (isVisible(candidate) && isButtonEnabled(candidate)) {
        return candidate;
      }
    }

    // 2. Native submit button if present
    const nativeSubmit = container.querySelector('button[type="submit"], input[type="submit"]');
    if (nativeSubmit && isVisible(nativeSubmit) && isButtonEnabled(nativeSubmit)) {
      return nativeSubmit;
    }

    // 3. Exact aria-label match in REVERSE DOM order (submit arrow is rightmost/last; avoids Avatar/Sticker/GIF/Switcher!)
    const exactSubmitLabels = new Set([
      'komentari',
      'komentar',
      'kirim komentar',
      'kirim',
      'balas',
      'posting',
      'comment',
      'post comment',
      'send comment',
      'send',
      'submit',
      'reply',
      'post',
    ]);

    const buttons = Array.from(
      container.querySelectorAll('div[role="button"][aria-label], button[aria-label]')
    );
    for (let i = buttons.length - 1; i >= 0; i--) {
      const btn = buttons[i];
      if (!isVisible(btn) || !isButtonEnabled(btn)) continue;
      const aria = normalizeText(btn.getAttribute('aria-label') || '');
      if (!aria) continue;
      if (COMMENT_SUBMIT_EXCLUDE.some((ex) => aria.includes(ex))) continue;
      if (exactSubmitLabels.has(aria)) {
        return btn;
      }
    }

    return null;
  }

  function closeModalDialogIfOpen(dialog) {
    if (!dialog || !dialog.isConnected || !isVisible(dialog)) return;
    const closeLabels = new Set(['tutup', 'close']);
    const buttons = Array.from(dialog.querySelectorAll('div[role="button"][aria-label], button[aria-label]'));
    for (const btn of buttons) {
      if (!isVisible(btn)) continue;
      const aria = normalizeText(btn.getAttribute('aria-label') || '');
      if (closeLabels.has(aria)) {
        humanClick(btn);
        return;
      }
    }
    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true })
    );
  }

  function dispatchEnterToCommentBox(commentBox) {
    if (!commentBox || !commentBox.isConnected) return;
    commentBox.focus();
    const enterOpts = {
      key: 'Enter',
      code: 'Enter',
      keyCode: 13,
      which: 13,
      shiftKey: false,
      ctrlKey: false,
      altKey: false,
      metaKey: false,
      bubbles: true,
      cancelable: true,
    };
    commentBox.dispatchEvent(new KeyboardEvent('keydown', enterOpts));
    commentBox.dispatchEvent(new KeyboardEvent('keypress', enterOpts));
    commentBox.dispatchEvent(new KeyboardEvent('keyup', enterOpts));
  }

  async function postFirstComment(postedText, commentText, preFoundArticle = null, beforeSnapshot = null, options = {}) {
    const { isPermalinkPage = false, expectedPostUrl = '' } = options;
    const canIdentify = isIdentifiableText(postedText);

    let article = preFoundArticle && preFoundArticle.isConnected ? preFoundArticle : null;
    if (!article) {
      if (isPermalinkPage) {
        // Never comment on a permalink page unless it is provably our own post
        const expectedId = String(expectedPostUrl).split('/').filter(Boolean).pop() || '';
        const isExpectedPage = Boolean(expectedId) && location.href.includes(expectedId);
        article = await waitFor(() => {
          const container = findPermalinkPostContainer();
          if (!container) return null;
          const isOwn = canIdentify
            ? matchesPostedText(normalizeForMatch(container.innerText || ''), postedText)
            : isExpectedPage;
          return isOwn ? container : null;
        }, 10000, 350);
      } else if (canIdentify) {
        // Scroll to top so Facebook renders the new post at the top of the group feed
        window.scrollTo({ top: 0, behavior: 'instant' });
        await sleep(1800);
        article = await waitFor(
          () => findNewlyPublishedPost(postedText, beforeSnapshot),
          10000,
          450
        );
        if (!article) {
          // Slight scroll nudge to trigger virtualized feed hydration, then scroll back up
          window.scrollBy({ top: 450, behavior: 'instant' });
          await sleep(900);
          window.scrollTo({ top: 0, behavior: 'instant' });
          await sleep(900);
          article = findNewlyPublishedPost(postedText, beforeSnapshot);
        }
      }
    }

    if (!article) {
      return {
        ok: false,
        failCode: 'POST_NOT_FOUND',
        postUrl: findToastPostUrl(beforeSnapshot?.urls),
        reason: canIdentify
          ? 'Postingan baru belum muncul di feed atas (mungkin perlu refresh/moderasi).'
          : 'Teks postingan terlalu pendek untuk dikenali, jadi komentar dilewati agar tidak salah postingan.',
      };
    }

    const postUrl = extractPostUrlFromArticle(article) || findToastPostUrl(beforeSnapshot?.urls);

    article.scrollIntoView({ behavior: 'instant', block: 'center' });
    await sleep(400);

    const beforeDialogs = new Set(Array.from(document.querySelectorAll('div[role="dialog"]')).filter(isVisible));
    const beforeBoxes = new Set(
      Array.from(document.querySelectorAll('div[contenteditable="true"][role="textbox"]')).filter(isVisible)
    );

    let located = null;
    const inlineBox = findCommentTextboxInContainer(article);
    if (inlineBox) {
      located = { commentBox: inlineBox, scope: article, openedDialog: null };
    } else {
      const trigger = findCommentTriggerInArticle(article);
      if (trigger) {
        humanClick(trigger);
        located = await waitFor(
          () => findCommentTextboxAnywhere(article, beforeDialogs, beforeBoxes),
          7500,
          250
        );

        // If clicking Comment opened a modal dialog that has a placeholder button instead of an open textbox, click it
        if (!located) {
          const newDlg = Array.from(document.querySelectorAll('div[role="dialog"]')).find(
            (d) => isVisible(d) && !beforeDialogs.has(d)
          );
          if (newDlg) {
            const innerTrigger = findCommentTriggerInArticle(newDlg);
            if (innerTrigger) {
              humanClick(innerTrigger);
              located = await waitFor(
                () => findCommentTextboxAnywhere(article, beforeDialogs, beforeBoxes),
                4500,
                250
              );
            }
          }
        }
      }
    }

    if (!located || !located.commentBox) {
      return {
        ok: false,
        failCode: 'COMMENT_BOX_NOT_FOUND',
        postUrl,
        reason: 'Kolom komentar tidak ditemukan pada postingan baru (mungkin komentar dinonaktifkan).',
      };
    }

    const { commentBox, scope: commentScope, openedDialog } = located;
    const beforeCommentArticles = commentScope
      ? commentScope.querySelectorAll('div[role="article"]').length
      : 0;

    const inserted = await insertTextIntoEditor(commentBox, commentText, { isComment: true });
    if (!inserted) {
      closeModalDialogIfOpen(openedDialog);
      return {
        ok: false,
        failCode: 'COMMENT_INSERT_FAILED',
        postUrl,
        reason: 'Gagal menuliskan teks komentar pertama.',
      };
    }

    // Wait for submit button to become enabled (FB takes a brief moment to parse links/state in Lexical)
    let submitBtn = await waitFor(() => findCommentSubmitButton(commentBox), 2500, 200);

    // If submit button is still disabled/not found, nudge Lexical state via execCommand space + Backspace
    if (!submitBtn && commentBox.isConnected) {
      try {
        commentBox.focus();
        document.execCommand('insertText', false, ' ');
        await sleep(150);
        document.execCommand('delete', false, null);
        await sleep(250);
      } catch {
        // Ignore nudge error
      }
      submitBtn = await waitFor(() => findCommentSubmitButton(commentBox), 2000, 200);
    }

    const commentNormSnippet = normalizeForMatch(commentText).slice(0, 28).trim();
    const isCommentConfirmed = () => {
      if (!commentBox.isConnected || !isVisible(commentBox)) return true;
      const boxText = normalizeText(commentBox.innerText || '');
      if (boxText.length === 0 && !commentBox.querySelector('img[alt]')) {
        return true;
      }
      if (commentScope && commentScope.isConnected) {
        const nowArticles = commentScope.querySelectorAll('div[role="article"]').length;
        if (nowArticles > beforeCommentArticles) return true;

        if (commentNormSnippet.length >= 4) {
          const scopeNorm = normalizeForMatch(commentScope.innerText || '');
          const boxNorm = normalizeForMatch(commentBox.innerText || '');
          const withoutBox = boxNorm ? scopeNorm.replace(boxNorm, '') : scopeNorm;
          if (withoutBox.includes(commentNormSnippet)) return true;
        }
      }
      return false;
    };

    let confirmed = false;

    // Attempt 1: Click enabled submit button
    if (submitBtn) {
      humanClick(submitBtn);
      confirmed = Boolean(await waitFor(isCommentConfirmed, 4500, 300));
    }

    // Attempt 2: Keyboard Enter fallback (if no submit button or click didn't trigger submission)
    if (!confirmed && commentBox.isConnected) {
      dispatchEnterToCommentBox(commentBox);
      confirmed = Boolean(await waitFor(isCommentConfirmed, 4500, 300));
    }

    // Attempt 3: Re-check submit button once more and trigger direct click
    if (!confirmed && commentBox.isConnected) {
      const retryBtn = findCommentSubmitButton(commentBox);
      if (retryBtn) {
        retryBtn.click();
        confirmed = Boolean(await waitFor(isCommentConfirmed, 3000, 300));
      }
    }

    if (!confirmed) {
      closeModalDialogIfOpen(openedDialog);
      return {
        ok: false,
        failCode: 'COMMENT_SUBMIT_UNCONFIRMED',
        postUrl,
        reason: 'Komentar sudah diketik tetapi pengiriman belum terkonfirmasi.',
      };
    }

    const finalPostUrl =
      postUrl ||
      extractPostUrlFromArticle(article) ||
      (openedDialog ? extractPostUrlFromArticle(openedDialog) : null);

    await sleep(700);
    closeModalDialogIfOpen(openedDialog);
    return { ok: true, postUrl: finalPostUrl };
  }

  function highlightArticleElement(article) {
    if (!article || !article.isConnected) return;
    article.scrollIntoView({ behavior: 'smooth', block: 'center' });
    const prevOutline = article.style.outline;
    const prevOffset = article.style.outlineOffset;
    const prevRadius = article.style.borderRadius;
    article.style.outline = '3px solid #10b981';
    article.style.outlineOffset = '4px';
    article.style.borderRadius = '10px';
    setTimeout(() => {
      if (article.isConnected) {
        article.style.outline = prevOutline;
        article.style.outlineOffset = prevOffset;
        article.style.borderRadius = prevRadius;
      }
    }, 5500);
  }

  /**
   * Ask the background worker right before clicking Post. It refuses when the queue was
   * paused, stopped, skipped, or replaced; no answer also means "do not post".
   */
  async function requestSubmitPermission({ jobId, index, runId }) {
    try {
      const res = await chrome.runtime.sendMessage({ type: 'CONFIRM_SUBMIT', jobId, index, runId });
      return Boolean(res?.allow);
    } catch {
      return false;
    }
  }

  window.__FB_AUTOPOST_RUN__ = async function runAutoPost(payload) {
    const executeRun = async () => {
      let submitClicked = false;
      try {
        const { text = '', images = [], dryRun = false, firstComment = '' } = payload || {};

      // 1. Check login / checkpoint before touching anything
      const authIssue = detectAuthOrCheckpoint();
      if (authIssue) {
        return { ok: false, ...authIssue };
      }

      // 2. Wait for composer trigger (generous timeout when many windows are open)
      const trigger = await waitFor(findComposerTrigger, 18000, 300);
      if (!trigger) {
        const postAuthIssue = detectAuthOrCheckpoint();
        if (postAuthIssue) return { ok: false, ...postAuthIssue };

        if (isLikelyNotMember()) {
          return {
            ok: false,
            code: 'NOT_A_MEMBER',
            message: 'Anda belum bergabung di grup ini (tombol Gabung Grup terdeteksi).',
          };
        }
        if (document.visibilityState === 'hidden') {
          return {
            ok: false,
            code: 'TAB_HIDDEN',
            message:
              'Tab/window Facebook dalam keadaan di-minimize (-) atau tertutup penuh window lain sehingga Facebook berhenti memuat. Biarkan window worker tetap terbuka.',
          };
        }
        return {
          ok: false,
          code: 'COMPOSER_NOT_FOUND',
          message: 'Kotak "Tulis sesuatu..." tidak ditemukan. Mungkin grup ini membatasi posting atau halaman belum termuat.',
        };
      }

      humanClick(trigger);

      // 3. Wait for Create Post modal
      const foundDialog = await waitFor(findPostDialog, 15000, 250);
      if (!foundDialog) {
        return {
          ok: false,
          code: document.visibilityState === 'hidden' ? 'TAB_HIDDEN' : 'COMPOSER_NOT_FOUND',
          message:
            document.visibilityState === 'hidden'
              ? 'Modal posting tidak muncul karena window Facebook sedang di-minimize (-) atau tertutup penuh.'
              : 'Modal pembuatan postingan tidak muncul setelah mengklik kotak tulis.',
        };
      }

      const { dialog, textbox } = foundDialog;
      await sleep(500);

      // 4. Insert text
      if (text && text.trim()) {
        const inserted = await insertTextIntoEditor(textbox, text);
        if (!inserted) {
          return {
            ok: false,
            code: 'TEXT_INSERT_FAILED',
            message:
              document.visibilityState === 'hidden'
                ? 'Gagal menuliskan teks karena window Facebook sedang di-minimize (-).'
                : 'Gagal menuliskan teks ke editor Facebook.',
          };
        }
      }

      // 5. Attach images
      if (images && images.length > 0) {
        const uploadRes = await attachImages(dialog, images);
        if (!uploadRes.ok) {
          return uploadRes;
        }
      }

      // 6. Dry-run stop before clicking submit
      if (dryRun) {
        return {
          ok: true,
          status: 'dry_run',
          message: 'Mode Uji Coba: teks & gambar terisi tanpa menekan tombol Posting.',
        };
      }

      // 7. Wait for Post button to be enabled and click it
      const postBtn = await waitFor(() => {
        const btn = findPostSubmitButton(dialog);
        return btn && isButtonEnabled(btn) ? btn : null;
      }, 15000, 300);

      if (!postBtn) {
        return {
          ok: false,
          code: 'POST_BUTTON_DISABLED',
          message: 'Tombol "Posting" tidak aktif atau tidak ditemukan.',
        };
      }

      // Snapshot top feed & pending state right before submitting to detect newly added post accurately
      const beforeSnapshot = captureFeedSnapshot();

      await sleep(600 + Math.floor(Math.random() * 600));
      if (!(await requestSubmitPermission(payload))) {
        return {
          ok: false,
          code: 'SUBMIT_DENIED',
          message: 'Dibatalkan sebelum tombol Posting diklik.',
        };
      }
      submitClicked = true;
      const submitClickedAt = Date.now();
      humanClick(postBtn);

      // 8. Wait for modal to close, dialog replacement, pending approval, or new post in feed
      const baseSubmitTimeoutMs = images && images.length > 0 ? 50000 : 34000;
      const maxExtendedSubmitMs = images && images.length > 0 ? 95000 : 70000;
      let replacedStreak = 0;
      let toastPostUrl = null;
      let lastSubmittingAt = submitClickedAt;

      const findOwnPost = () =>
        isIdentifiableText(text) ? findNewlyPublishedPost(text, beforeSnapshot) : null;

      const checkSubmitOutcome = () => {
        if (!toastPostUrl) {
          toastPostUrl = findToastPostUrl(beforeSnapshot.urls);
        }

        const dialogErr = detectDialogPostError(dialog);
        if (dialogErr) return dialogErr;

        const stillOpen = dialog.isConnected && isVisible(dialog);
        if (!stillOpen) return 'closed';

        if (isDialogSubmitting(dialog)) {
          lastSubmittingAt = Date.now();
        }

        if (detectPendingApprovalToast(dialog, beforeSnapshot.hadPendingPhrase)) {
          return 'pending_approval';
        }

        const blockNow = detectAuthOrCheckpoint();
        if (blockNow) return blockNow;

        if (detectPostSuccessSignal(dialog, textbox)) {
          return 'closed';
        }

        // Detect when Facebook swaps the dialog content (e.g., cross-post or confirmation modal)
        const composerGone =
          (!textbox.isConnected || !isVisible(textbox)) &&
          !findPostSubmitButton(dialog) &&
          !isDialogSubmitting(dialog);
        if (composerGone) {
          replacedStreak++;
          if (replacedStreak >= 2) return 'dialog_replaced';
        } else {
          replacedStreak = 0;
        }

        // After 3s, also check if the new post already rendered in the group feed
        if (Date.now() - submitClickedAt >= 3000) {
          const newArticle = findOwnPost();
          if (newArticle) return 'feed_confirmed';
        }

        return null;
      };

      let completed = null;
      const submitWaitStart = Date.now();
      while (true) {
        completed = checkSubmitOutcome();
        if (completed) break;
        const elapsed = Date.now() - submitWaitStart;
        const stillActivelySubmitting =
          dialog.isConnected && isVisible(dialog) && Date.now() - lastSubmittingAt < 5000;
        const limitMs = stillActivelySubmitting ? maxExtendedSubmitMs : baseSubmitTimeoutMs;
        if (elapsed >= limitMs) break;
        await sleep(400);
      }

      if (completed && typeof completed === 'object' && completed.code) {
        return { ok: false, ...completed };
      }

      await sleep(1000);
      if (!toastPostUrl) {
        toastPostUrl = findToastPostUrl(beforeSnapshot.urls);
      }

      if (
        completed === 'pending_approval' ||
        detectPendingApprovalToast(dialog, beforeSnapshot.hadPendingPhrase)
      ) {
        const pendingUrl = findPendingContentUrl();
        const note = firstComment && firstComment.trim()
          ? 'Postingan terkirim (menunggu persetujuan admin — komentar pertama dilewati).'
          : 'Postingan terkirim dan menunggu persetujuan admin grup.';
        return {
          ok: true,
          status: 'pending_approval',
          postUrl: pendingUrl,
          commentStatus: firstComment && firstComment.trim() ? 'skipped_pending' : 'none',
          message: note,
        };
      }

      let confirmedPublished =
        completed === 'closed' ||
        completed === 'dialog_replaced' ||
        completed === 'feed_confirmed';

      // Fallback verification even if waitFor timed out: check feed once more so uploads are not marked failed
      let publishedArticle = null;
      try {
        publishedArticle = findOwnPost();
        if (!publishedArticle && !confirmedPublished) {
          publishedArticle = await waitFor(
            findOwnPost,
            3500,
            500
          );
        }
        if (publishedArticle) {
          confirmedPublished = true;
        }
      } catch {
        // Ignore feed lookup errors
      }

      if (confirmedPublished) {
        let postUrl = toastPostUrl || null;
        try {
          if (!publishedArticle) {
            publishedArticle = await waitFor(
              findOwnPost,
              firstComment && firstComment.trim() ? 9000 : 4000,
              500
            );
          }
          if (publishedArticle) {
            postUrl = extractPostUrlFromArticle(publishedArticle) || postUrl;
          }
        } catch {
          // Post already succeeded; never fail because permalink lookup errored
        }

        if (firstComment && firstComment.trim()) {
          try {
            const commentRes = await postFirstComment(
              text,
              firstComment,
              publishedArticle,
              beforeSnapshot
            );
            postUrl = postUrl || commentRes.postUrl || null;
            if (commentRes.ok) {
              return {
                ok: true,
                status: 'posted',
                postUrl,
                commentStatus: 'commented',
                message: 'Postingan berhasil diterbitkan + komentar pertama ditambahkan.',
              };
            }
            return {
              ok: true,
              status: 'posted',
              postUrl,
              commentStatus: 'failed',
              commentFailCode: commentRes.failCode || 'COMMENT_FAILED',
              commentReason: commentRes.reason,
              message: `Postingan terbit, tetapi komentar pertama gagal: ${commentRes.reason}`,
            };
          } catch (commentErr) {
            const reason = commentErr?.message || 'Error tidak terduga';
            return {
              ok: true,
              status: 'posted',
              postUrl,
              commentStatus: 'failed',
              commentFailCode: 'COMMENT_EXCEPTION',
              commentReason: reason,
              message: `Postingan terbit, tetapi komentar pertama gagal: ${reason}`,
            };
          }
        }

        return {
          ok: true,
          status: 'posted',
          postUrl,
          commentStatus: 'none',
          message: 'Postingan berhasil diterbitkan ke grup.',
        };
      }

      const stillSubmittingAtTimeout =
        dialog.isConnected && isVisible(dialog) && isDialogSubmitting(dialog);
      return {
        ok: false,
        code: 'SUBMIT_UNCONFIRMED',
        status: 'unconfirmed',
        message: stillSubmittingAtTimeout
          ? 'Facebook masih tertahan di status "Memposting" (sering terjadi jika window Chrome tertutup penuh oleh aplikasi lain). Nonaktifkan background occlusion Chrome atau biarkan sebagian window terlihat.'
          : 'Tombol Posting sudah diklik, tetapi konfirmasi belum terdeteksi. Klik "Cek" untuk memastikan apakah sudah terbit.',
      };
      } catch (err) {
        if (submitClicked) {
          return {
            ok: false,
            code: 'SUBMIT_UNCONFIRMED',
            status: 'unconfirmed',
            message: `Tombol Posting sudah diklik, namun verifikasi terganggu (${err?.message || 'error'}). Klik "Cek" untuk memastikan.`,
          };
        }
        return {
          ok: false,
          code: 'UNKNOWN',
          message: err?.message || 'Terjadi kesalahan tidak terduga saat memposting.',
        };
      }
    };

    // Hold a Web Lock while posting so Chromium does not aggressively freeze this tab in the background
    if (navigator?.locks?.request) {
      return navigator.locks.request('fb_autopost_active_run', { mode: 'shared' }, executeRun);
    }
    return executeRun();
  };

  window.__FB_AUTOPOST_VERIFY__ = async function verifyPostInGroup(payload) {
    try {
      const { text = '' } = payload || {};

      const authIssue = detectAuthOrCheckpoint();
      if (authIssue) {
        return { ok: false, ...authIssue };
      }

      // Wait for at least one feed article or pending indicator to appear
      await waitFor(
        () => getTopLevelArticles(1).length > 0 || Boolean(findPendingContentUrl()),
        8000,
        350
      );

      let article = findNewlyPublishedPost(text, null, 12);
      if (!article) {
        // Scroll slightly to trigger lazy feed render and check again
        window.scrollBy({ top: 650, behavior: 'instant' });
        await sleep(1200);
        article = findNewlyPublishedPost(text, null, 14);
      }

      if (article) {
        const postUrl = extractPostUrlFromArticle(article);
        highlightArticleElement(article);
        return {
          ok: true,
          found: true,
          status: 'posted',
          postUrl,
          message: 'Postingan ditemukan sudah terbit di grup ini.',
        };
      }

      // Check for pending approval indicators on the group page
      const pendingUrl = findPendingContentUrl();
      const bodyText = getNoticeText();
      // The "my content" link alone is on every group page, so it proves nothing
      const hasPendingBanner =
        PENDING_APPROVAL_PHRASES.some((p) => bodyText.includes(p));

      if (hasPendingBanner) {
        return {
          ok: true,
          found: true,
          status: 'pending_approval',
          postUrl: pendingUrl,
          message: 'Terdeteksi postingan menunggu persetujuan admin di grup ini.',
        };
      }

      window.scrollTo({ top: 0, behavior: 'smooth' });
      return {
        ok: true,
        found: false,
        status: 'not_found',
        postUrl: null,
        message: 'Postingan belum terlihat di feed atas. Periksa langsung di tab Facebook yang baru dibuka.',
      };
    } catch (err) {
      return {
        ok: false,
        message: err?.message || 'Gagal memeriksa postingan di halaman grup.',
      };
    }
  };

  window.__FB_AUTOPOST_COMMENT__ = async function runAutoCommentFallback(payload) {
    try {
      const { text = '', firstComment = '', isPermalinkPage = false, postUrl = '' } = payload || {};
      if (!firstComment || !firstComment.trim()) {
        return { ok: false, failCode: 'EMPTY_COMMENT', reason: 'Teks komentar kosong.' };
      }

      const authIssue = detectAuthOrCheckpoint();
      if (authIssue) {
        return { ok: false, failCode: authIssue.code, reason: authIssue.message };
      }

      const res = await postFirstComment(text, firstComment, null, null, {
        isPermalinkPage,
        expectedPostUrl: postUrl,
      });
      return res;
    } catch (err) {
      return {
        ok: false,
        failCode: 'COMMENT_EXCEPTION',
        reason: err?.message || 'Gagal menjalankan fallback komentar.',
      };
    }
  };

  // Expose pure helpers for automated testing
  window.__FB_AUTOPOST_INTERNALS__ = {
    normalizeText,
    normalizeForMatch,
    detectAuthOrCheckpoint,
    insertTextIntoEditor,
    matchesPostedText,
    getTopLevelArticles,
    captureFeedSnapshot,
    findNewlyPublishedPost,
    findCommentTriggerInArticle,
    findCommentTextboxInContainer,
    findCommentTextboxAnywhere,
    findCommentSubmitButton,
    postFirstComment,
    findToastPostUrl,
  };
})();
