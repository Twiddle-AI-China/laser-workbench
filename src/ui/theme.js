'use strict';

const windowControls = navigator.windowControlsOverlay;
if (windowControls) {
  const syncChrome = () => document.documentElement.toggleAttribute('data-window-controls', windowControls.visible);
  windowControls.addEventListener('geometrychange', syncChrome);
  syncChrome();
}

function twiddleTokens(...names) {
  const css = getComputedStyle(document.documentElement);
  return Object.fromEntries(names.map(name => [name, css.getPropertyValue('--' + name).trim()]));
}
