import assert from 'node:assert/strict';

export async function assertTwiddleTheme(page, primaryAction) {
  await page.waitForFunction(selector =>
    /rgb\(17, 18, 20\) 3px 3px/.test(getComputedStyle(document.querySelector(selector)).boxShadow), primaryAction);
  const theme = await page.evaluate(async selector => {
    const logo = document.querySelector('img.brand-logo');
    await logo.decode();
    const type = await document.fonts.load('11px "Space Mono"');
    const color = getComputedStyle(document.querySelector('.brand-header')).backgroundColor;
    const action = getComputedStyle(document.querySelector(selector));
    return {
      color, logoProtocol: new URL(logo.currentSrc).protocol, logoWidth: logo.naturalWidth,
      fontLoaded: type.some(face => face.status === 'loaded' && face.family.includes('Space Mono')),
      radius: action.borderRadius, shadow: action.boxShadow
    };
  }, primaryAction);
  assert.equal(theme.color, 'rgb(36, 92, 255)');
  assert.equal(theme.logoProtocol, 'file:');
  assert.ok(theme.logoWidth > 0);
  assert.ok(theme.fontLoaded, 'Space Mono should be available offline');
  assert.equal(theme.radius, '0px');
  assert.match(theme.shadow, /rgb\(17, 18, 20\) 3px 3px/);
}

export async function assertCompactFrame(page, viewport, selectors) {
  const previous = page.viewportSize() || await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  try {
    await page.setViewportSize(viewport);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const bounds = await page.evaluate(selectors => ({
      overflow: document.documentElement.scrollWidth - innerWidth,
      outside: selectors.filter(selector => {
        const { width, height, left, top, right, bottom } = document.querySelector(selector).getBoundingClientRect();
        return width < 24 || height < 24 || left < 0 || top < 0 || right > innerWidth || bottom > innerHeight;
      })
    }), selectors);
    assert.ok(bounds.overflow <= 1, `horizontal overflow at ${viewport.width}px`);
    assert.deepEqual(bounds.outside, [], `controls outside a ${viewport.width} × ${viewport.height} window`);
  } finally { await page.setViewportSize(previous); }
}

export async function assertWindowsTitleBar(application, page, selectors, compactWidth) {
  if (process.platform !== 'win32') return;
  const win = await application.browserWindow(page);
  assert.equal(await application.evaluate(({ Menu }) => Menu.getApplicationMenu() === null), true);
  assert.equal(await win.evaluate(win => !win.isMenuBarVisible() && win.isClosable()), true);
  const check = async () => {
    await page.waitForFunction(() => navigator.windowControlsOverlay?.visible &&
      document.documentElement.hasAttribute('data-window-controls'));
    const chrome = await page.evaluate(selectors => {
      const safe = navigator.windowControlsOverlay.getTitlebarAreaRect();
      const header = document.querySelector('.brand-header');
      return {
        top: header.getBoundingClientRect().top,
        nativeSpace: innerWidth - safe.width,
        drag: getComputedStyle(header).getPropertyValue('app-region'),
        overlap: selectors.filter(selector => {
          const item = document.querySelector(selector);
          const rect = item.getBoundingClientRect();
          return rect.left < safe.left || rect.right > safe.right ||
            getComputedStyle(item).getPropertyValue('app-region') !== 'no-drag';
        })
      };
    }, selectors);
    assert.equal(chrome.top, 0);
    assert.ok(chrome.nativeSpace > 60, 'Native title bar controls need reserved space');
    assert.equal(chrome.drag, 'drag');
    assert.deepEqual(chrome.overlap, []);
  };
  await check();
  const original = await win.evaluate(win => win.getBounds());
  const width = await page.evaluate(() => innerWidth);
  try {
    await win.evaluate((win, width) => win.setContentSize(width, 650), compactWidth);
    await page.waitForFunction(width => Math.abs(innerWidth - width) < 4, compactWidth);
    await check();
  } finally {
    await win.evaluate((win, original) => win.setBounds(original), original);
    await page.waitForFunction(width => Math.abs(innerWidth - width) < 4, width);
  }
}

export async function assertMacTitleBar(application, page, { sheet = false } = {}) {
  if (process.platform !== 'darwin') return;
  const win = await application.browserWindow(page);
  const native = await win.evaluate(win => ({
    topInset: win.getContentBounds().y - win.getBounds().y,
    modal: win.isModal(),
    position: win.getWindowButtonPosition()
  }));
  assert.equal(native.modal, sheet);
  assert.ok(Math.abs(native.topInset) < 10, 'The separate native title bar should not use a second row');
  if (sheet) {
    assert.equal(await page.evaluate(() => navigator.windowControlsOverlay?.visible ?? false), false);
    assert.equal(await page.locator('#back').isVisible(), true);
  } else {
    assert.deepEqual(native.position, { x: 16, y: 28 });
    await page.waitForFunction(() => navigator.windowControlsOverlay?.visible &&
      document.documentElement.hasAttribute('data-window-controls'));
    const chrome = await page.evaluate(() => {
      const safe = navigator.windowControlsOverlay.getTitlebarAreaRect();
      const header = document.querySelector('.brand-header');
      return {
        safeLeft: safe.left, safeRight: safe.right,
        logo: header.querySelector('.brand-logo').getBoundingClientRect().left,
        settings: header.querySelector('#machineSettings').getBoundingClientRect().right,
        drag: getComputedStyle(header).getPropertyValue('app-region'),
        click: getComputedStyle(header.querySelector('#connect')).getPropertyValue('app-region')
      };
    });
    assert.ok(chrome.safeLeft > 45, 'Space is reserved to the right of the traffic lights');
    assert.ok(chrome.logo >= chrome.safeLeft && chrome.settings <= chrome.safeRight);
    assert.equal(chrome.drag, 'drag');
    assert.equal(chrome.click, 'no-drag');
  }
}
