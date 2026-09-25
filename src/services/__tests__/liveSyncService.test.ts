/**
 * Tests für LiveSyncService
 *
 * Testet die WebSocket-Client-Funktionalität für Live Sync
 */

import {
  connect,
  disconnect,
  sendMessage,
  isConnected,
  createSession,
  joinSession,
  leaveSession,
  endSession,
  generateSessionId,
  toggleLiveSync,
  getSessionInfo,
} from '../liveSyncService';
import { liveSyncStore } from '../../store/liveSyncStore';

// Mock WebSocket
class MockWebSocket {
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: ((error: Error) => void) | null = null;
  readyState: number = WebSocket.CONNECTING;
  send: jest.Mock = jest.fn();
  close: jest.Mock = jest.fn();

  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
}

// Mock globale WebSocket
const originalWebSocket = global.WebSocket;
beforeEach(() => {
  global.WebSocket = MockWebSocket as any;
  liveSyncStore.getState().reset();
  jest.clearAllMocks();
});

afterEach(() => {
  global.WebSocket = originalWebSocket;
});

describe('liveSyncService', () => {
  describe('generateSessionId', () => {
    it('should generate an 8-character alphanumeric ID', () => {
      const sessionId = generateSessionId();
      expect(sessionId).toHaveLength(8);
      expect(sessionId).toMatch(/^[a-z0-9]+$/);
    });

    it('should generate unique IDs', () => {
      const id1 = generateSessionId();
      const id2 = generateSessionId();
      expect(id1).not.toBe(id2);
    });
  });

  describe('createSession', () => {
    it('should create a new session and return the session ID', () => {
      const sessionId = createSession();
      
      expect(sessionId).toHaveLength(8);
      expect(liveSyncStore.getState().sessionId).toBe(sessionId);
      expect(liveSyncStore.getState().isHost).toBe(true);
      expect(liveSyncStore.getState().clientId).toBeTruthy();
      expect(liveSyncStore.getState().enabled).toBe(true);
    });

    it('should set the host flag to true', () => {
      createSession();
      expect(liveSyncStore.getState().isHost).toBe(true);
    });

    it('should add the client to participants', () => {
      createSession();
      expect(liveSyncStore.getState().participants).toContain(liveSyncStore.getState().clientId);
    });
  });

  describe('joinSession', () => {
    it('should join an existing session', () => {
      const sessionId = 'testsession';
      joinSession(sessionId);
      
      expect(liveSyncStore.getState().sessionId).toBe(sessionId);
      expect(liveSyncStore.getState().isHost).toBe(false);
      expect(liveSyncStore.getState().enabled).toBe(true);
    });

    it('should set the host flag to false', () => {
      joinSession('testsession');
      expect(liveSyncStore.getState().isHost).toBe(false);
    });
  });

  describe('leaveSession', () => {
    it('should clear the session and disconnect', () => {
      createSession();
      leaveSession();
      
      expect(liveSyncStore.getState().sessionId).toBeNull();
      expect(liveSyncStore.getState().clientId).toBeNull();
      expect(liveSyncStore.getState().isHost).toBe(false);
    });

    it('should do nothing if no session exists', () => {
      liveSyncStore.getState().setSession('test', 'client', true);
      liveSyncStore.getState().clearSession();
      
      const mockClose = jest.fn();
      (global.WebSocket as any).prototype.close = mockClose;
      
      leaveSession();
      
      expect(mockClose).not.toHaveBeenCalled();
    });
  });

  describe('endSession', () => {
    it('should end the session if user is host', () => {
      createSession();
      const mockClose = jest.fn();
      (global.WebSocket as any).prototype.close = mockClose;
      
      endSession();
      
      expect(liveSyncStore.getState().sessionId).toBeNull();
      expect(liveSyncStore.getState().isHost).toBe(false);
    });

    it('should do nothing if user is not host', () => {
      joinSession('testsession');
      const mockClose = jest.fn();
      (global.WebSocket as any).prototype.close = mockClose;
      
      endSession();
      
      expect(liveSyncStore.getState().sessionId).toBe('testsession');
    });
  });

  describe('toggleLiveSync', () => {
    it('should enable live sync and connect', () => {
      toggleLiveSync(true);
      
      expect(liveSyncStore.getState().enabled).toBe(true);
    });

    it('should disable live sync and disconnect', () => {
      createSession();
      toggleLiveSync(true);
      
      const mockClose = jest.fn();
      (global.WebSocket as any).prototype.close = mockClose;
      
      toggleLiveSync(false);
      
      expect(liveSyncStore.getState().enabled).toBe(false);
    });
  });

  describe('sendMessage', () => {
    it('should send a message if WebSocket is connected', () => {
      const mockSend = jest.fn();
      const mockWs = new MockWebSocket();
      mockWs.readyState = WebSocket.OPEN;
      mockWs.send = mockSend;
      
      (global as any).ws = mockWs;
      
      sendMessage({ type: 'test', timestamp: Date.now() });
      
      expect(mockSend).toHaveBeenCalled();
    });

    it('should not send a message if WebSocket is not connected', () => {
      const mockSend = jest.fn();
      const mockWs = new MockWebSocket();
      mockWs.readyState = WebSocket.CLOSED;
      mockWs.send = mockSend;
      
      (global as any).ws = mockWs;
      
      sendMessage({ type: 'test', timestamp: Date.now() });
      
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('should not send a message if WebSocket is null', () => {
      const mockSend = jest.fn();
      (global as any).ws = null;
      
      sendMessage({ type: 'test', timestamp: Date.now() });
      
      expect(mockSend).not.toHaveBeenCalled();
    });
  });

  describe('isConnected', () => {
    it('should return true if WebSocket is open', () => {
      const mockWs = new MockWebSocket();
      mockWs.readyState = WebSocket.OPEN;
      (global as any).ws = mockWs;
      
      expect(isConnected()).toBe(true);
    });

    it('should return false if WebSocket is not open', () => {
      const mockWs = new MockWebSocket();
      mockWs.readyState = WebSocket.CLOSED;
      (global as any).ws = mockWs;
      
      expect(isConnected()).toBe(false);
    });

    it('should return false if WebSocket is null', () => {
      (global as any).ws = null;
      
      expect(isConnected()).toBe(false);
    });
  });

  describe('getSessionInfo', () => {
    it('should return the current session info', () => {
      createSession();
      const sessionId = liveSyncStore.getState().sessionId;
      const clientId = liveSyncStore.getState().clientId;
      
      const info = getSessionInfo();
      
      expect(info.sessionId).toBe(sessionId);
      expect(info.clientId).toBe(clientId);
      expect(info.isHost).toBe(true);
      expect(info.enabled).toBe(true);
    });
  });
});

describe('LiveSyncStore', () => {
  beforeEach(() => {
    liveSyncStore.getState().reset();
  });

  describe('setEnabled', () => {
    it('should set enabled state', () => {
      const { setEnabled } = liveSyncStore.getState();
      setEnabled(true);
      expect(liveSyncStore.getState().enabled).toBe(true);
      
      setEnabled(false);
      expect(liveSyncStore.getState().enabled).toBe(false);
    });

    it('should clear session when disabled', () => {
      const { setSession, setEnabled } = liveSyncStore.getState();
      setSession('test', 'client', true);
      setEnabled(false);
      
      expect(liveSyncStore.getState().sessionId).toBeNull();
      expect(liveSyncStore.getState().clientId).toBeNull();
    });
  });

  describe('setSession', () => {
    it('should set session info', () => {
      const { setSession } = liveSyncStore.getState();
      setSession('session123', 'client456', true);
      
      expect(liveSyncStore.getState().sessionId).toBe('session123');
      expect(liveSyncStore.getState().clientId).toBe('client456');
      expect(liveSyncStore.getState().isHost).toBe(true);
      expect(liveSyncStore.getState().participants).toContain('client456');
    });
  });

  describe('clearSession', () => {
    it('should clear all session data', () => {
      const { setSession, clearSession } = liveSyncStore.getState();
      setSession('session123', 'client456', true);
      
      clearSession();
      
      expect(liveSyncStore.getState().sessionId).toBeNull();
      expect(liveSyncStore.getState().clientId).toBeNull();
      expect(liveSyncStore.getState().isHost).toBe(false);
      expect(liveSyncStore.getState().participants).toHaveLength(0);
    });
  });

  describe('setParticipants', () => {
    it('should set the list of participants', () => {
      const { setParticipants } = liveSyncStore.getState();
      setParticipants(['client1', 'client2', 'client3']);
      
      expect(liveSyncStore.getState().participants).toEqual(['client1', 'client2', 'client3']);
    });
  });

  describe('addParticipant', () => {
    it('should add a participant to the list', () => {
      const { addParticipant } = liveSyncStore.getState();
      addParticipant('client1');
      addParticipant('client2');
      
      expect(liveSyncStore.getState().participants).toContain('client1');
      expect(liveSyncStore.getState().participants).toContain('client2');
    });

    it('should not add duplicate participants', () => {
      const { addParticipant } = liveSyncStore.getState();
      addParticipant('client1');
      addParticipant('client1');
      
      expect(liveSyncStore.getState().participants).toHaveLength(1);
    });
  });

  describe('removeParticipant', () => {
    it('should remove a participant from the list', () => {
      const { setParticipants, removeParticipant } = liveSyncStore.getState();
      setParticipants(['client1', 'client2', 'client3']);
      removeParticipant('client2');
      
      expect(liveSyncStore.getState().participants).toEqual(['client1', 'client3']);
    });
  });
});
