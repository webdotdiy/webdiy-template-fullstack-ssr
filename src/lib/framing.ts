// framedOutsidePreview(): true when this page is inside another page's frame, outside
//   the dev server's preview. Draw destructive buttons disabled until it
//   has run and reads false; while it reads true, show FRAMED_LINE.

export const FRAMED_LINE = 'Open this page in its own tab to make this change.';

export function framedOutsidePreview(): boolean {
  if (import.meta.env.DEV) {
    return false;
  }

  try {
    return window.top !== window.self;
  } catch {
    return true;
  }
}
