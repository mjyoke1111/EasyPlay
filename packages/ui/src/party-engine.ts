/**
 * Watch Party voice/video + serverless relay engine. Loaded lazily: a separate Vite chunk on
 * web/desktop/mobile and a separate classic `vendor/party-engine.js` script on Smart TVs, so the
 * TV cold-boot bundle stays small. Must not import app modules (api/store) to stay standalone.
 */
export { PartyMeshCall, DEFAULT_ICE_SERVERS, MAX_CALL_PEERS } from './party-call';
export type { CallPeer, CallPeerInfo } from './party-call';
export { relayCreate, relayGet, relaySetState, relayHandle, relayWaitConnected, relayDestroy, hasRelayRoom } from './party-relay';
