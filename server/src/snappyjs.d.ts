declare module 'snappyjs' {
  export function compress(input: Buffer | Uint8Array | ArrayBuffer | string): Buffer;
  export function uncompress(input: Buffer | Uint8Array | ArrayBuffer | string): Buffer | Uint8Array;
}
