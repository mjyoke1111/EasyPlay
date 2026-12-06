/** Minimal ambient declaration for the untyped castv2-client package. */
declare module 'castv2-client' {
  export class Client {
    connect(options: string | { host: string; port?: number }, callback?: () => void): void;
    launch<T>(app: new (...args: unknown[]) => T, callback?: (err?: Error, player?: T) => void): void;
    on(event: string, listener: (...args: any[]) => void): this;
    once(event: string, listener: (...args: any[]) => void): this;
    off?(event: string, listener: (...args: any[]) => void): this;
    close(): void;
  }
  export class DefaultMediaReceiver {
    static APP_ID: string;
    load(media: unknown, options: Record<string, unknown>, callback?: (err?: Error, status?: unknown) => void): void;
    load(media: unknown, callback?: (err?: Error, status?: unknown) => void): void;
    stop(callback?: () => void): void;
  }
}
