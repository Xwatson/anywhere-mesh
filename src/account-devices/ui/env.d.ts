export interface DesktopWindowState {
  maximized: boolean;
  fullscreen: boolean;
  platform: string;
  frameless: boolean;
}

export interface DesktopDeviceBridge {
  readonly platform?: string;
  readonly frameless?: boolean;
  request: (method: string, params?: Record<string, any>) => Promise<any>;
  getPathForFile?: (file: File) => string;
  onEvent: (listener: (data: any) => void) => () => void;
}

declare global {
  interface Window {
    desktopDevice?: DesktopDeviceBridge;
  }
}
