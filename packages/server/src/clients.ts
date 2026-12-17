import type { WebSocket } from 'ws';
import { isSafeKey } from './ssrf';

/** Connected screens and screen-to-screen cast offers. */
export interface CastStream {
  url: string;
  title: string;
  type?: string;
  headers?: Record<string, string>;
  site?: string;
  startSec?: number;
  imdb?: string;
  tmdb?: string;
  mediaType?: 'movie' | 'series';
  season?: number;
  episode?: number;
  poster?: string;
  backdrop?: string;
  live?: boolean;
  subtitles?: Array<{ url: string; lang?: string; label?: string }>;
}

interface Client {
  ws: WebSocket;
  id: string;
  name: string;
  kind: string;
  allowedFrom?: { id: string; ws: WebSocket };
}

export class ClientRegistry {
  private clients = new Map<string, Client>();

  add(ws: WebSocket, id: string, name: string, kind: string): boolean {
    const cleanId = String(id ?? '').trim();
    if (!isSafeKey(cleanId, 128)) return false;
    const existing = this.clients.get(cleanId);
    if (existing && existing.ws !== ws && existing.ws.readyState === 1) {
      return false;
    }
    for (const [key, client] of this.clients) if (client.ws === ws && key !== cleanId) this.clients.delete(key);
    this.clients.set(cleanId, {
      ws,
      id: cleanId,
      name: String(name ?? '').trim().slice(0, 64) || 'easyPLAY',
      kind: String(kind ?? '').trim().slice(0, 32) || 'device'
    });
    return true;
  }

  remove(ws: WebSocket): Client | undefined {
    let removed: Client | undefined;
    for (const [id, client] of this.clients) {
      if (client.ws === ws) {
        this.clients.delete(id);
        removed = client;
      } else if (client.allowedFrom?.ws === ws) {
        delete client.allowedFrom;
      }
    }
    return removed;
  }

  idOf(ws: WebSocket): string {
    for (const c of this.clients.values()) if (c.ws === ws) return c.id;
    return '';
  }

  nameOf(id: string): string {
    return this.clients.get(id)?.name ?? 'a device';
  }

  list(): Array<{ id: string; name: string; kind: string }> {
    return [...this.clients.values()].map(({ id, name, kind }) => ({ id, name, kind }));
  }

  get(id: string): Client | undefined {
    return this.clients.get(id);
  }

  send(id: string, type: string, data: unknown): boolean {
    const client = this.clients.get(id);
    if (!client || client.ws.readyState !== 1) return false;
    try {
      client.ws.send(JSON.stringify({ type, data }));
      return true;
    } catch {
      return false;
    }
  }

  offer(targetId: string, from: { id: string; name: string }, stream: CastStream): boolean {
    const target = this.clients.get(targetId);
    if (!target || target.ws.readyState !== 1) return false;
    const sender = from.id ? this.clients.get(from.id) : undefined;
    const trusted = Boolean(
      from.id &&
      target.allowedFrom &&
      target.allowedFrom.id === from.id &&
      sender &&
      sender.ws === target.allowedFrom.ws &&
      sender.ws.readyState === 1
    );
    return this.send(targetId, 'cast:offer', { from, stream, trusted });
  }

  allow(targetId: string, fromId: string): void {
    const target = this.clients.get(targetId);
    const from = fromId ? this.clients.get(fromId) : undefined;
    if (!target) return;
    if (from && from.ws.readyState === 1) {
      target.allowedFrom = { id: fromId, ws: from.ws };
    } else {
      delete target.allowedFrom;
    }
  }
}
