// Maps KeyboardEvent.code to java.awt.event.KeyEvent VK_* codes, which the host injects with Robot.

const VK = {
  Enter: 10, NumpadEnter: 10, Backspace: 8, Tab: 9, ShiftLeft: 16, ShiftRight: 16,
  ControlLeft: 17, ControlRight: 17, AltLeft: 18, AltRight: 18, Pause: 19, CapsLock: 20,
  Escape: 27, Space: 32, PageUp: 33, PageDown: 34, End: 35, Home: 36,
  ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40,
  Comma: 44, Minus: 45, Period: 46, Slash: 47, Semicolon: 59, Equal: 61,
  BracketLeft: 91, Backslash: 92, BracketRight: 93,
  NumpadMultiply: 106, NumpadAdd: 107, NumpadSubtract: 109, NumpadDecimal: 110, NumpadDivide: 111,
  Delete: 127, NumLock: 144, ScrollLock: 145, PrintScreen: 154, Insert: 155,
  MetaLeft: 524, MetaRight: 524, OSLeft: 524, OSRight: 524, ContextMenu: 525,
  Backquote: 192, Quote: 222, IntlBackslash: 153,
};

for (let i = 0; i <= 9; i++) {
  VK[`Digit${i}`] = 48 + i;
  VK[`Numpad${i}`] = 96 + i;
}
for (let i = 0; i < 26; i++) VK[`Key${String.fromCharCode(65 + i)}`] = 65 + i;
for (let i = 1; i <= 12; i++) VK[`F${i}`] = 111 + i;
for (let i = 13; i <= 24; i++) VK[`F${i}`] = 61440 + (i - 13);

export const AwtModifiers = Object.freeze({ SHIFT: 64, CTRL: 128, META: 256, ALT: 512 });

export function toAwtKeyCode(code) {
  return VK[code] ?? 0;
}

export function awtModifiers(event) {
  return (event.shiftKey ? AwtModifiers.SHIFT : 0)
    | (event.ctrlKey ? AwtModifiers.CTRL : 0)
    | (event.metaKey ? AwtModifiers.META : 0)
    | (event.altKey ? AwtModifiers.ALT : 0);
}

/** Builds a RemoteKeyboardEvent payload, or null for keys the host cannot inject. */
export function toRemoteKeyEvent(event, action) {
  const keyCode = toAwtKeyCode(event.code);
  if (!keyCode) return null;
  return {
    action,
    keyCode,
    keyChar: event.key && event.key.length === 1 ? event.key : '\u0000',
    modifiers: awtModifiers(event),
  };
}

export const CTRL_ALT_DEL_SEQUENCE = [17, 18, 127];
