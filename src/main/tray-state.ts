export interface TrayPresentation {
  running: boolean;
  tooltip: string;
  menuKey: string;
}

export interface TrayPresentationChanges {
  image: boolean;
  tooltip: boolean;
  menu: boolean;
}

/** Avoid native GTK/AppIndicator work when a health refresh leaves the tray unchanged. */
export function trayPresentationChanges(
  previous: TrayPresentation | null,
  next: TrayPresentation
): TrayPresentationChanges {
  return {
    image: previous === null || previous.running !== next.running,
    tooltip: previous === null || previous.tooltip !== next.tooltip,
    menu: previous === null || previous.menuKey !== next.menuKey
  };
}
