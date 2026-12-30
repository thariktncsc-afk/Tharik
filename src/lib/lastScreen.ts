/**
 * The screen this tab showed before the one it shows now, so a finished step
 * (a notification test) can take the person back to it. Kept in memory only: a
 * new tab, or a reload, has no earlier screen and goes to the Dashboard.
 */
let current = '';
let previous = '';

/** The app shell reports every change of screen. */
export function noteScreen(path: string): void {
  if (path === current) return;
  // Moving about inside one screen (its filters, ?id=…) does not make it its own "previous".
  if (current.split('?')[0] !== path.split('?')[0]) previous = current;
  current = path;
}

export const previousScreen = (): string => previous || '/dashboard';
