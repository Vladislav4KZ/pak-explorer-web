declare module 'tga-js' {
  export default class TgaLoader {
    load(data: Uint8Array): void;
    getDataURL(type?: string): string;
  }
}