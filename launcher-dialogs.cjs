'use strict';

function launcherDialogs(dialog, getFocusedWindow) {
  const pending = new WeakMap();

  function opened(window) {
    if (!window || window.isDestroyed()) return () => {};
    let state = pending.get(window);
    if (!state) {
      state = { count: 0, restoreWindow: window.isFocused(), restoreContents: window.webContents.isFocused() };
      pending.set(window, state);
    }
    state.count += 1;
    return () => {
      state.count -= 1;
      if (state.count) return;
      pending.delete(window);
      if (!state.restoreWindow) return;
      setImmediate(() => {
        if (window.isDestroyed() || !window.isVisible() || window.isMinimized() || pending.has(window)) return;
        const focused = getFocusedWindow();
        if (focused && focused !== window) return;
        if (!window.isFocused()) window.focus();
        if (state.restoreContents && window.isFocused() && !window.webContents.isDestroyed()) {
          window.webContents.focus();
        }
      });
    };
  }

  function asyncDialog(method) {
    return async (window, options) => {
      const closed = opened(window);
      try {
        return await dialog[method](window, options);
      } finally {
        closed();
      }
    };
  }

  return {
    showOpenDialog: asyncDialog('showOpenDialog'),
    showSaveDialog: asyncDialog('showSaveDialog'),
    showMessageBox: asyncDialog('showMessageBox'),
    showMessageBoxSync(window, options) {
      const closed = opened(window);
      try {
        return dialog.showMessageBoxSync(window, options);
      } finally {
        closed();
      }
    },
  };
}

module.exports = { launcherDialogs };
