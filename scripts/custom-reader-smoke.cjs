// Start `yarn start`, then pass an installed Custom executable or --source-main
// to use the repository's Electron dependency and current main/preload code.
const { _electron: electron, expect } = require('@playwright/test');
const fs = require('fs'), path = require('path');
const assert = require('assert/strict');
const { isInside } = require('../src/utils/main/custom/runtime');
(async () => {
  const sourceMain = process.argv[2] === '--source-main';
  const executablePath = sourceMain ? require('electron') : process.argv[2];
  assert.ok(executablePath && path.isAbsolute(executablePath) && fs.existsSync(executablePath), 'Pass the absolute path to Koodo Reader Custom.exe');
  if (!sourceMain) assert.equal(path.basename(executablePath).toLowerCase(), 'koodo reader custom.exe');
  const output = path.resolve(__dirname, '../dist'); fs.mkdirSync(output, { recursive: true });
  let app;
  const root = fs.mkdtempSync(path.join(require('os').tmpdir(), 'krc-test-reader-'));
  try {
    const env = { ...process.env, KRC_TEST_PROFILE: root, ELECTRON_IS_DEV: sourceMain ? '1' : '0' }; delete env.ELECTRON_RUN_AS_NODE;
    app = await electron.launch({ executablePath, args: sourceMain ? [path.resolve(__dirname, '..')] : [], env, timeout: 60000 });
    const locations = await app.evaluate(({ app }) => ['userData', 'sessionData', 'temp', 'logs', 'crashDumps'].map(name => app.getPath(name)));
    assert.ok(locations.every(location => isInside(root, location)), 'Every writable profile location must be isolated');
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach(window => { window.webContents.setBackgroundThrottling(false); window.showInactive(); }));
    if (!sourceMain) {
      // Ignore Playwright arguments in installed versions that predate the open-file queue.
      await app.evaluate(({ ipcMain }) => { ipcMain.removeAllListeners('get-file-data'); ipcMain.on('get-file-data', event => { event.returnValue = ''; }); });
    }
  const context = app.context();
  await context.route('**/*', route => {
    const protocol = new URL(route.request().url()).protocol, hostname = new URL(route.request().url()).hostname;
    return ['data:', 'blob:'].includes(protocol) || ['127.0.0.1','localhost'].includes(hostname) ? route.continue() : route.abort();
  });
  await context.addInitScript(() => {
    window.__speech = { speaking: false, paused: false, utterances: [], getVoices: () => [{ name: 'FixtureVoice', lang: 'en-US', localService: true, default: true }],
      speak(msg) { this.utterances.push(msg); this.speaking = true; }, cancel() { this.speaking = false; this.paused = false; }, pause() { this.paused = true; }, resume() { this.paused = false; } };
    Object.defineProperty(window, 'speechSynthesis', { value: window.__speech });
    window.SpeechSynthesisUtterance = class { text = ''; };
  });
  const page = await app.firstWindow(), errors = [];
  // waitForFunction treats an async predicate's Promise as truthy before it resolves.
  const waitForAsync = (predicate, arg) => expect.poll(() => page.evaluate(predicate, arg), { timeout: 30000 }).toBeTruthy();
  const waitForReader = () => waitForAsync(async () => {
    const state = (await import('/src/store/useAppStore.ts')).useAppStore.getState();
    return state.book.isReading && !!state.reader.htmlBook?.rendition;
  });
  page.on('pageerror', error => { errors.push(error.message); console.error('PAGE_ERROR', error.message); });
    const bridgeWindow = app.waitForEvent('window');
    await app.evaluate(async ({ BrowserWindow }, preload) => {
      const testWindow = new BrowserWindow({ show: false, webPreferences: { preload, contextIsolation: true, nodeIntegration: false } });
      await testWindow.loadURL('about:blank');
    }, path.resolve('preload.js'));
    const bridgePage = await bridgeWindow;
    await bridgePage.setContent('<input type="file" id="synthetic-file">');
    const dropFixture = path.join(root, 'synthetic-drop.txt'); fs.writeFileSync(dropFixture, 'Synthetic file path fixture');
    await bridgePage.locator('#synthetic-file').setInputFiles(dropFixture);
    assert.equal(await bridgePage.evaluate(() => window.electronAPI.getPathForFile(document.querySelector('input').files[0])), dropFixture);
    assert.equal(await bridgePage.evaluate(() => { try { window.electronAPI.getPathForFile({}); return false; } catch { return true; } }), true);
    await bridgePage.close();
    console.log('PASS current preload resolves genuine selected files and rejects arbitrary objects');
    await page.goto('http://127.0.0.1:3000/');
    await page.waitForTimeout(1000);
    await page.evaluate(async () => {
      const { ConfigService } = await import('/src/assets/lib/kookit-extra-browser.min.js');
      const { default: BookUtil } = await import('/src/utils/file/bookUtil.ts');
      const { default: DatabaseService } = await import('/src/utils/storage/databaseService.ts');
      const text = '<!doctype html><html><head><title>Synthetic reader check</title></head><body><h1>Synthetic reader check</h1>' + Array.from({length: 25}, (_, i) => `<p>Paragraph ${i + 1}. Reading while selecting text should preserve this selection. This is a synthetic book for reader interaction checks.</p>`).join('') + '</body></html>';
      const bytes = new TextEncoder().encode(text);
      const book = { key: 'reader-fixture', name: 'Synthetic reader check', author: 'Test', description: '', md5: 'fixture', cover: '', format: 'HTML', publisher: '', size: bytes.length, page: 1, path: '', charset: 'utf-8', published: '', modified: '', identifier: '', language: 'en', subject: '', rights: '', isbn: '', layout: '' };
      ConfigService.setReaderConfig('readerMode', 'single'); ConfigService.setReaderConfig('animation', 'none');
      // Reproduce the stale IME lock left behind by an interrupted search.
      ConfigService.setReaderConfig('isNavLocked', 'yes'); ConfigService.setReaderConfig('isTempLocked', 'yes');
      ConfigService.setReaderConfig('voiceEngine', 'system'); ConfigService.setReaderConfig('voiceName', 'FixtureVoice'); ConfigService.setReaderConfig('voiceLocale', 'en-US');
      ConfigService.setItem('isFirst', 'no'); ConfigService.setItem('isFirstRun', 'no');
      ConfigService.setListConfig('Fixture tag', 'noteTags');
      await BookUtil.addBook(book.key, 'html', bytes.buffer);
      await DatabaseService.saveRecord(book, 'books');
    });
    await page.goto('http://127.0.0.1:3000/#/html/reader-fixture?title=Synthetic');
    // Hash navigation reuses the manager's store; reload to exercise startup hydration.
    await page.reload();
    await waitForReader();
    await page.waitForTimeout(1800);
    const originalPosition = await page.evaluate(async () => {
      const { useAppStore } = await import('/src/store/useAppStore.ts');
      const rendition = useAppStore.getState().reader.htmlBook.rendition;
      window.__originalNextPage = rendition.next.bind(rendition);
      rendition.next = async () => { throw new Error('Synthetic toolbar page failure'); };
      window.__turnFailureObserved = false;
      window.addEventListener('unhandledrejection', event => {
        if (event.reason?.message === 'Synthetic toolbar page failure') { event.preventDefault(); window.__turnFailureObserved = true; }
      }, { once: true });
      return { position: rendition.getPosition(), page: (await rendition.getProgress()).currentPage };
    });
    await page.locator('.reader-bottom-toolbar .next-chapter:not(.next-chapter-double)').evaluate(node => node.click());
    await page.waitForFunction(() => window.__turnFailureObserved);
    await page.evaluate(async () => { const { useAppStore } = await import('/src/store/useAppStore.ts'); useAppStore.getState().reader.htmlBook.rendition.next = window.__originalNextPage; });
    await page.waitForTimeout(250);
    await page.locator('.reader-bottom-toolbar .next-chapter:not(.next-chapter-double)').evaluate(node => node.click());
    await waitForAsync(async previous => { const { useAppStore } = await import('/src/store/useAppStore.ts'); return (await useAppStore.getState().reader.htmlBook.rendition.getProgress()).currentPage > previous; }, originalPosition.page);
    await page.evaluate(async position => { const { useAppStore } = await import('/src/store/useAppStore.ts'); await useAppStore.getState().reader.htmlBook.rendition.goToPosition(JSON.stringify(position)); }, originalPosition.position);
    console.log('PASS new bottom-toolbar page turning recovers after an injected failure');
    const navigationIsHidden = () => page.waitForFunction(() => document.querySelector('.navigation-panel-container').getBoundingClientRect().right <= 0, undefined, { timeout: 5000 });
    const clickBook = () => page.evaluate(async () => {
      const { useAppStore } = await import('/src/store/useAppStore.ts');
      const { getIframeDoc } = await import('/src/utils/reader/docUtil.ts');
      getIframeDoc(useAppStore.getState().book.currentBook)[0].querySelector('p').click();
    });
    const openNavigation = () => page.locator('.left-panel').evaluate(node => node.click());
    await navigationIsHidden();
    await openNavigation();
    await page.waitForFunction(() => !document.querySelector('.navigation-panel-container').style.transform);
    await clickBook();
    await navigationIsHidden();
    console.log('PASS a stale IME lock does not keep the navigation panel open');
    const toggleNavigation = () => page.evaluate(() => window.dispatchEvent(new CustomEvent('koodo-reading-panel-toggle', { detail: { position: 'left' } })));
    const assertNavigationOpen = () => page.waitForFunction(() => !document.querySelector('.navigation-panel-container').style.transform);
    const navigationConfig = () => page.evaluate(async () => {
      const { ConfigService } = await import('/src/assets/lib/kookit-extra-browser.min.js');
      return { pin: ConfigService.getReaderConfig('isNavLocked'), temporary: ConfigService.getReaderConfig('isTempLocked') };
    });
    assert.deepEqual(await navigationConfig(), { pin: 'no', temporary: '' });
    await openNavigation();
    await page.locator('.navigation-panel-container').hover();
    const center = await page.evaluate(() => ({ x: innerWidth / 2, y: innerHeight / 2 }));
    await page.mouse.move(center.x, center.y);
    await navigationIsHidden();
    console.log('PASS moving the pointer out of the unpinned navigation panel hides it');
    for (const [tab, inputSelector, searchSelector] of [
      [0, '.book-content-search-input', '.book-content-expand'],
      [1, '.book-nav-search-input', '.book-nav-expand'],
    ]) {
      await openNavigation(); await assertNavigationOpen();
      await page.locator('.navigation-navigation .book-bookmark-title').nth(tab).evaluate(node => node.click());
      const search = page.locator(searchSelector).filter({ has: page.locator('.icon-search') });
      await search.evaluate(node => node.click());
      const input = page.locator(inputSelector);
      await input.evaluate(node => { node.focus(); node.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: 'zhong' })); });
      await toggleNavigation(); await assertNavigationOpen();
      assert.deepEqual(await navigationConfig(), { pin: 'no', temporary: '' });
      await input.evaluate(node => node.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '' })));
      await toggleNavigation(); await navigationIsHidden();
      await openNavigation();
      await input.evaluate(node => { node.focus(); node.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })); node.blur(); });
      await toggleNavigation(); await navigationIsHidden();
      await openNavigation();
      await input.evaluate(node => { node.focus(); node.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })); });
      await search.evaluate(node => node.click());
      await input.waitFor({ state: 'detached' });
      await toggleNavigation(); await navigationIsHidden();
    }
    console.log('PASS chapter and bookmark IME guards release on completion, blur and input removal');
    await openNavigation();
    await page.locator('.navigation-search-box .header-search-box').focus();
    const bookSearch = page.locator('.header-search-container .header-search-box');
    await bookSearch.waitFor();
    await bookSearch.evaluate(node => { node.focus(); node.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })); });
    await toggleNavigation(); await assertNavigationOpen();
    await bookSearch.evaluate(node => node.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })));
    await toggleNavigation(); await navigationIsHidden();
    await openNavigation();
    await bookSearch.evaluate(node => { node.focus(); node.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })); node.blur(); });
    await toggleNavigation(); await navigationIsHidden();
    await openNavigation();
    await bookSearch.evaluate(node => { node.focus(); node.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })); });
    await page.locator('.nav-close-icon').evaluate(node => node.click());
    await bookSearch.waitFor({ state: 'detached' });
    await toggleNavigation(); await navigationIsHidden();
    assert.deepEqual(await navigationConfig(), { pin: 'no', temporary: '' });
    console.log('PASS full-book search cannot persist or strand a temporary navigation lock');
    await openNavigation();
    await page.locator('.nav-lock-icon').evaluate(node => node.click());
    await page.waitForTimeout(1000);
    assert.equal((await navigationConfig()).pin, 'yes');
    await clickBook(); await assertNavigationOpen();
    await page.reload();
    await waitForReader();
    await assertNavigationOpen();
    await page.locator('.book-content-expand').filter({ has: page.locator('.icon-search') }).evaluate(node => node.click());
    await page.locator('.book-content-search-input').evaluate(node => {
      node.focus(); node.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      node.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })); node.blur();
    });
    assert.deepEqual(await navigationConfig(), { pin: 'yes', temporary: '' });
    await page.locator('.nav-lock-icon').evaluate(node => node.click());
    await page.waitForTimeout(1000);
    await clickBook(); await navigationIsHidden();
    await page.reload();
    await waitForReader();
    await navigationIsHidden();
    console.log('PASS intentional pins survive input and restart; unlocking restores the default hidden panel');
    const openSpeech = () => page.locator('.icon-earphone-line').evaluate(node => node.closest('.reader-setting-icon-container').click());
    await openSpeech();
    await page.locator('.tts-player-btn-main').waitFor();
    await page.locator('.tts-player-btn-main').evaluate(node => node.click());
    await page.waitForFunction(() => window.__speech.utterances.length > 0 && window.__speech.speaking);
    const count = await page.evaluate(() => window.__speech.utterances.length);
    console.log('PASS playback started');
    await page.locator('.speech-dialog-close').evaluate(node => node.click());
    await page.locator('.tts-player-btn-main').waitFor({ state: 'hidden' });
    await openSpeech();
    assert.match(await page.locator('.tts-player-btn-main').innerText(), /Pause|暂停/);
    assert.equal(await page.locator('.tts-player-btn').last().isDisabled(), false);
    assert.equal(await page.evaluate(() => window.__speech.speaking), true);
    console.log('PASS playback and controls survive panel hide/reopen');
    await page.locator('.tts-player-btn-main').evaluate(node => node.click());
    assert.equal(await page.evaluate(() => window.__speech.paused), true);
    assert.match(await page.locator('.tts-player-btn-main').innerText(), /Resume|继续/);
    await page.locator('.tts-player-btn-main').evaluate(node => node.click());
    assert.equal(await page.evaluate(() => window.__speech.paused), false);
    assert.equal(await page.evaluate(() => window.__speech.utterances.length), count);
    console.log('PASS pause/resume without restarting the utterance');
    const selected = await page.evaluate(async () => {
      const { useAppStore } = await import('/src/store/useAppStore.ts');
      const { getIframeDoc } = await import('/src/utils/reader/docUtil.ts');
      const state = useAppStore.getState(), doc = getIframeDoc(state.book.currentBook)[0], paragraph = doc.querySelectorAll('p')[1];
      paragraph.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      const range = doc.createRange(); range.selectNodeContents(paragraph);
      const selection = doc.getSelection(); selection.removeAllRanges(); selection.addRange(range);
      paragraph.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
      paragraph.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      window.__speech.utterances.at(-1).onend();
      return selection.toString();
    });
    await page.waitForTimeout(350);
    assert.ok(selected.length > 20);
    await page.locator('.popup-menu-container .popup-menu-box').first().waitFor();
    const quote = await page.evaluate(async () => {
      const { useAppStore } = await import('/src/store/useAppStore.ts');
      const { getIframeDoc } = await import('/src/utils/reader/docUtil.ts');
      return getIframeDoc(useAppStore.getState().book.currentBook)[0].getSelection().toString();
    });
    assert.equal(quote, selected);
    console.log('PASS selection and popup survive completion of a spoken sentence');
    await page.locator('.note-option').evaluate(node => node.click());
    await page.locator('.note-editor').waitFor();
    await page.locator('.tag-list-item').filter({ hasText: 'Fixture tag' }).locator('.center').evaluate(node => node.click());
    await page.locator('.tag-list-item.active-tag').waitFor();
    assert.match(await page.locator('.tag-list-item.active-tag').innerText(), /Fixture tag/);
    const markdownType = page.locator('.note-type-tabs').getByRole('button', { name: 'MD', exact: true });
    await markdownType.click();
    await page.locator('.editor-box').fill('**A synthetic note**');
    assert.equal(await page.locator('.note-preview-pane strong').innerText(), 'A synthetic note');
    await page.locator('.note-button-container .book-manage-title').last().evaluate(node => node.click());
    await page.locator('.note-editor').waitFor({ state: 'detached' });
    const notes = await page.evaluate(async () => (await import('/src/utils/storage/databaseService.ts')).default.getRecordsByBookKey('reader-fixture', 'notes'));
    assert.equal(notes.length, 1); assert.deepEqual(notes[0].tag, ['Fixture tag']);
    assert.equal(notes[0].type, 'markdown'); assert.equal(notes[0].notes, '**A synthetic note**');
    console.log('PASS first-click tag feedback and saved note');
    await page.evaluate(async key => {
      const state = (await import('/src/store/useAppStore.ts')).useAppStore.getState();
      state.handleNoteKey(key); state.handleMenuMode('note'); state.handleOpenMenu(true);
    }, notes[0].key);
    await page.locator('.tag-list-item.active-tag').waitFor();
    assert.equal(await markdownType.getAttribute('aria-pressed'), 'true');
    const safePreview = await page.evaluate(async () => {
      const { renderNoteHtml } = await import('/src/components/noteContent/component.tsx');
      return renderNoteHtml('<b>Safe</b><script>alert(1)</script><img src="x" onerror="alert(1)">', 'html');
    });
    assert.ok(safePreview.includes('<b>Safe</b>')); assert.doesNotMatch(safePreview, /script|onerror/i);
    console.log('PASS rich note preview, database type round trip and sanitized HTML');
    const tag = page.locator('.tag-list-item').filter({ hasText: 'Fixture tag' }).locator('.center');
    await tag.evaluate(node => node.click());
    assert.equal(await page.locator('.tag-list-item.active-tag').count(), 0);
    await tag.evaluate(node => node.click());
    await page.locator('.tag-list-item.active-tag').waitFor();
    await page.locator('.note-button-container .book-manage-title').last().evaluate(node => node.click());
    await page.locator('.note-editor').waitFor({ state: 'detached' });
    console.log('PASS existing-note tag selection updates immediately');
    await openSpeech();
    await page.locator('.tts-player-btn').last().evaluate(node => node.click());
    assert.equal(await page.evaluate(() => window.__speech.speaking), false);
    console.log('PASS stop after panel reopen');
    await page.evaluate(async () => {
      const { ConfigService } = await import('/src/assets/lib/kookit-extra-browser.min.js');
      const { useAppStore } = await import('/src/store/useAppStore.ts');
      const { default: Plugin } = await import('/src/models/Plugin.ts');
      const { default: TTS } = await import('/src/utils/reader/ttsUtil.ts');
      const voice = { name: 'FixtureCustomVoice', locale: 'en-US', language: 'en-US', plugin: 'fixture-voice-plugin', config: {} };
      useAppStore.getState().handlePlugins([new Plugin('fixture-voice-plugin', 'voice', 'Fixture', '', '1', '', {}, [], [voice])]);
      ConfigService.setReaderConfig('voiceEngine', voice.plugin); ConfigService.setReaderConfig('voiceName', voice.name);
      const bytes = new Uint8Array(44 + 8000 * 8 * 2), view = new DataView(bytes.buffer);
      const ascii = (offset, value) => [...value].forEach((character, i) => view.setUint8(offset + i, character.charCodeAt(0)));
      ascii(0, 'RIFF'); view.setUint32(4, bytes.length - 8, true); ascii(8, 'WAVE'); ascii(12, 'fmt '); view.setUint32(16, 16, true);
      view.setUint16(20, 1, true); view.setUint16(22, 1, true); view.setUint32(24, 8000, true); view.setUint32(28, 16000, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
      ascii(36, 'data'); view.setUint32(40, bytes.length - 44, true);
      const url = URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' })) + '#fixture.wav';
      window.__customRequests = 0;
      TTS.getAudioPath = async () => { const first = ++window.__customRequests === 1; if (first) await new Promise(resolve => setTimeout(resolve, 450)); return url; };
    });
    await page.locator('.tts-player-btn-main').evaluate(node => node.click());
    await page.waitForFunction(() => window.__customRequests > 0);
    await page.locator('.tts-player-btn-main').evaluate(node => node.click());
    await page.waitForTimeout(850);
    assert.equal(await page.evaluate(async () => { const { default: TTS } = await import('/src/utils/reader/ttsUtil.ts'); return !!TTS.getPlayer()?.playing(); }), false);
    assert.match(await page.locator('.tts-player-btn-main').innerText(), /Resume|继续/);
    console.log('PASS pause during custom voice generation does not play late audio');
    await page.locator('.tts-player-btn-main').evaluate(node => node.click());
    await waitForAsync(async () => (await import('/src/utils/reader/ttsUtil.ts')).default.getPlayer()?.playing());
    await page.waitForTimeout(150);
    await page.locator('.tts-player-btn-main').evaluate(node => node.click());
    const pausedAt = await page.evaluate(async () => { const player = (await import('/src/utils/reader/ttsUtil.ts')).default.getPlayer(); window.__pausedPlayer = player; return player.seek(); });
    await page.locator('.speech-dialog-close').evaluate(node => node.click());
    await page.locator('.tts-player-btn-main').waitFor({ state: 'hidden' });
    await openSpeech();
    assert.match(await page.locator('.tts-player-btn-main').innerText(), /Resume|继续/);
    await page.locator('.tts-player-btn-main').evaluate(node => node.click());
    const resumed = await page.evaluate(async () => { const player = (await import('/src/utils/reader/ttsUtil.ts')).default.getPlayer(); return { same: player === window.__pausedPlayer, position: player.seek(), playing: player.playing() }; });
    assert.equal(resumed.same, true); assert.equal(resumed.playing, true); assert.ok(resumed.position >= pausedAt);
    await page.locator('.tts-player-btn').last().evaluate(node => node.click());
    console.log('PASS real Howler audio pauses and resumes at the same position after panel reopen');
    await page.evaluate(() => { window.__customRequests = 0; });
    await page.locator('.tts-player-btn-main').evaluate(node => node.click());
    await page.waitForFunction(() => window.__customRequests > 0);
    await page.locator('.tts-player-btn-main').evaluate(node => node.click());
    await page.locator('.tts-player-btn-main').evaluate(node => node.click());
    await waitForAsync(async () => (await import('/src/utils/reader/ttsUtil.ts')).default.getPlayer()?.playing());
    await page.locator('.tts-player-btn').last().evaluate(node => node.click());
    console.log('PASS immediate pause/resume during generation reuses the pending load');
    await page.evaluate(async () => {
      const { ConfigService } = await import('/src/assets/lib/kookit-extra-browser.min.js');
      ConfigService.setReaderConfig('appSkin', 'night'); ConfigService.setReaderConfig('backgroundColor', 'rgba(44,47,49,1)');
      ConfigService.setReaderConfig('textColor', 'rgba(255,255,255,1)'); ConfigService.setReaderConfig('animation', 'overlay');
      ConfigService.setReaderConfig('isEinkMode', 'yes');
    });
    await page.reload();
    await waitForReader();
    await page.waitForTimeout(1500);
    const appearance = await page.evaluate(async () => {
      const { ConfigService } = await import('/src/assets/lib/kookit-extra-browser.min.js');
      const { useAppStore } = await import('/src/store/useAppStore.ts');
      const { getIframeDoc } = await import('/src/utils/reader/docUtil.ts');
      const doc = getIframeDoc(useAppStore.getState().book.currentBook)[0];
      return { enabled: document.documentElement.dataset.eink, background: getComputedStyle(doc.body).backgroundColor, color: getComputedStyle(doc.querySelector('p')).color,
        grayscale: getComputedStyle(document.getElementById('root')).filter, savedBackground: ConfigService.getReaderConfig('backgroundColor'), savedAnimation: ConfigService.getReaderConfig('animation') };
    });
    assert.equal(appearance.enabled, 'true'); assert.equal(appearance.background, 'rgb(255, 255, 255)'); assert.equal(appearance.color, 'rgb(0, 0, 0)');
    assert.equal(appearance.grayscale, 'grayscale(1)'); assert.equal(appearance.savedBackground, 'rgba(44,47,49,1)'); assert.equal(appearance.savedAnimation, 'overlay');
    console.log('PASS monochrome reader body and unchanged saved appearance preferences');
    const overlayCount = await page.evaluate(async () => {
      const { useAppStore } = await import('/src/store/useAppStore.ts');
      let count = 0;
      const observer = new MutationObserver(records => records.forEach(record => record.addedNodes.forEach(node => {
        if (node instanceof Element && node.classList.contains('koodo-overlay-turn')) count++;
      })));
      observer.observe(document.body, { childList: true });
      await useAppStore.getState().reader.htmlBook.rendition.next();
      await new Promise(resolve => setTimeout(resolve, 450)); observer.disconnect();
      return count;
    });
    assert.equal(overlayCount, 0); console.log('PASS E-ink page turns skip overlay screenshots and animation');
    await page.screenshot({ path: path.join(output, 'reader-eink.png') });
    const ended = await page.evaluate(() => new Promise(resolve => {
      const style = document.createElement('style'); style.textContent = '@keyframes fixture-animation { from { opacity: 0; } to { opacity: 1; } }'; document.head.append(style);
      const element = document.createElement('div'); element.style.animation = 'fixture-animation 1s'; element.addEventListener('animationend', () => { element.remove(); style.remove(); resolve(true); }, { once: true }); document.body.append(element);
      setTimeout(() => resolve(false), 500);
    }));
    assert.equal(ended, true); console.log('PASS imperceptible animations still release dialog lifecycle callbacks');
    await page.evaluate(async () => (await import('/src/assets/lib/kookit-extra-browser.min.js')).ConfigService.setReaderConfig('isEinkMode', 'no'));
    await page.reload(); await page.waitForTimeout(1800);
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark');
    console.log('PASS disabling E-ink restores the saved dark theme');
    assert.deepEqual(errors, [], 'The source renderer must not raise uncaught errors');
    fs.writeFileSync(path.join(output, 'custom-reader-smoke.json'), JSON.stringify({ passed: true, mode: 'isolated Windows runtime with localhost source renderer', sourceMain, checks: ['preload-native-file-path', 'toolbar-error-unlock', 'stale-navigation-lock', 'navigation-mouse-leave', 'navigation-ime-lifecycle', 'full-book-search-ime', 'navigation-pin-restoration', 'selection-during-speech', 'new-note-tag-feedback', 'rich-note-preview-persistence-sanitization', 'existing-note-tag-feedback', 'speech-panel-reopen', 'system-pause-resume', 'custom-loading-pause', 'custom-position-resume', 'custom-fast-pause-resume', 'stop-after-reopen', 'monochrome-book-style', 'eink-overlay-disabled', 'eink-theme-restoration', 'dialog-animation-lifecycle'] }, null, 2));
  } finally {
    if (app) await app.close();
    if (root && path.dirname(path.resolve(root)) === path.resolve(require('os').tmpdir()) && path.basename(root).startsWith('krc-test-reader-')) fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
