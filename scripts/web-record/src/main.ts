import { record } from '@rrweb/record';
import type { eventWithTime } from '@rrweb/types';

// ============================================================================
// TYPES & INTERFACES
// ============================================================================

interface JWTPayload {
  sub: string;
  aud: string;
  [key: string]: any;
}

interface SessionData {
  id: string;
  timestamp: number;
  isValid: boolean;
  timeRemaining: number;
}

interface BatchData {
  events: eventWithTime[];
  sizeBytes: number;
}

interface BatchQueueConfig {
  maxBytes: number;
  maxTimeMs: number;
  sendFn: (batch: eventWithTime[]) => Promise<void>;
  onError?: (error: Error, batch: eventWithTime[]) => void;
}

interface RecordingConfig {
  projectId: string;
  jwtToken: string;
}

interface SessionManager {
  getSessionId(): string;
  getSessionInfo(): SessionData | null;
  clearSession(): void;
  isSessionValid(): boolean;
}

interface RecorderManager {
  start(): void;
  stop(): void;
  restart(): void;
}

// ============================================================================
// CONSTANTS
// ============================================================================

const SESSION_TIMEOUT_MS = 15 * 60 * 1000; // 15 minutes
const SESSION_ID_KEY = 'sky_watch_session_id';
const SESSION_TIMESTAMP_KEY = 'sky_watch_session_timestamp';
const MONITOR_INTERVAL_MS = 30 * 1000; // 30 seconds
const CLEANUP_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
const BATCH_MAX_BYTES = 800 * 1024; // 800KB
const BATCH_MAX_TIME_MS = 10 * 1000; // 10 seconds

const INGESTION_SERVER_ENDPOINT = import.meta.env.VITE_INGESTION_SERVER_ENDPOINT;

const RECORDING_CONFIG = {
  maskAllInputs: false,
  maskInputOptions: {},
  slimDOMOptions: {
    script: false,
    comment: true,
    headFavicon: true,
    headWhitespace: true,
    headMetaDescKeywords: true,
    headMetaSocial: true,
    headMetaRobots: true,
    headMetaHttpEquiv: true,
    headMetaAuthorship: true,
    headMetaVerification: true,
  },
};

// ============================================================================
// JWT UTILITIES
// ============================================================================

class JWTManager {
  private static decodeJWT(token: string): JWTPayload | null {
    try {
      const parts = token.split('.');
      if (parts.length !== 3) return null;

      const payload = parts[1];
      const paddedPayload = payload + '='.repeat((4 - payload.length % 4) % 4);
      const decodedPayload = atob(paddedPayload.replace(/-/g, '+').replace(/_/g, '/'));

      return JSON.parse(decodedPayload);
    } catch {
      return null;
    }
  }

  private static validatePayload(payload: JWTPayload): boolean {
    return !!(payload.sub && payload.aud && payload.aud === window.location.hostname);
  }

  static getProjectIdFromToken(token: string): string | null {
    const payload = this.decodeJWT(token);
    return payload && this.validatePayload(payload) ? payload.sub : null;
  }

  static getTokenFromScript(): string | null {
    const currentScript = document.currentScript as HTMLScriptElement | null;
    return currentScript?.getAttribute('data-token') || null;
  }
}

// ============================================================================
// SESSION MANAGER
// ============================================================================

class SessionManagerImpl implements SessionManager {
  private monitorInterval: NodeJS.Timeout | null = null;
  private cleanupInterval: NodeJS.Timeout | null = null;

  constructor() {
    this.setupCleanup();
  }

  private createNewSession(): SessionData {
    const sessionData: SessionData = {
      id: crypto.randomUUID(),
      timestamp: Date.now(),
      isValid: true,
      timeRemaining: SESSION_TIMEOUT_MS
    };

    sessionStorage.setItem(SESSION_ID_KEY, sessionData.id);
    sessionStorage.setItem(SESSION_TIMESTAMP_KEY, sessionData.timestamp.toString());

    return sessionData;
  }

  private isTimestampValid(timestamp: number): boolean {
    return (Date.now() - timestamp) < SESSION_TIMEOUT_MS;
  }

  private calculateSessionInfo(storedId: string, storedTimestamp: string): SessionData {
    const timestamp = parseInt(storedTimestamp, 10);
    const isValid = this.isTimestampValid(timestamp);
    const timeRemaining = isValid ? Math.max(0, SESSION_TIMEOUT_MS - (Date.now() - timestamp)) : 0;

    return {
      id: storedId,
      timestamp,
      isValid,
      timeRemaining
    };
  }

  getSessionId(): string {
    const storedId = sessionStorage.getItem(SESSION_ID_KEY);
    const storedTimestamp = sessionStorage.getItem(SESSION_TIMESTAMP_KEY);

    if (storedId && storedTimestamp) {
      const sessionInfo = this.calculateSessionInfo(storedId, storedTimestamp);

      if (sessionInfo.isValid) {
        return sessionInfo.id;
      } else {
        this.clearSession();
      }
    }

    return this.createNewSession().id;
  }

  getSessionInfo(): SessionData | null {
    const storedId = sessionStorage.getItem(SESSION_ID_KEY);
    const storedTimestamp = sessionStorage.getItem(SESSION_TIMESTAMP_KEY);

    if (!storedId || !storedTimestamp) {
      return null;
    }

    return this.calculateSessionInfo(storedId, storedTimestamp);
  }

  isSessionValid(): boolean {
    const sessionInfo = this.getSessionInfo();
    return sessionInfo?.isValid ?? false;
  }

  clearSession(): void {
    sessionStorage.removeItem(SESSION_ID_KEY);
    sessionStorage.removeItem(SESSION_TIMESTAMP_KEY);
  }

  private setupCleanup(): void {
    this.cleanupInterval = setInterval(() => {
      if (!this.isSessionValid()) {
        this.clearSession();
      }
    }, CLEANUP_INTERVAL_MS);
  }

  startMonitoring(): void {
    this.monitorInterval = setInterval(() => {
      if (!this.isSessionValid()) {
        this.onSessionExpired();
      }
    }, MONITOR_INTERVAL_MS);
  }

  stopMonitoring(): void {
    if (this.monitorInterval) {
      clearInterval(this.monitorInterval);
      this.monitorInterval = null;
    }
  }

  cleanup(): void {
    this.stopMonitoring();
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
      this.cleanupInterval = null;
    }
  }

  private onSessionExpired(): void {
    // This will be overridden by the recorder manager
  }
}

// ============================================================================
// BATCH QUEUE
// ============================================================================

class BatchQueue {
  private config: BatchQueueConfig;
  private activeBatch: eventWithTime[] = [];
  private activeBatchSizeBytes = 0;
  private batchTimer: NodeJS.Timeout | null = null;
  private isProcessingQueue = false;
  private batchQueue: BatchData[] = [];

  constructor(config: BatchQueueConfig) {
    this.config = config;
  }

  private getEventSize(event: eventWithTime): number {
    return new TextEncoder().encode(JSON.stringify(event)).length;
  }

  private createBatchFromActive(): BatchData {
    return {
      events: [...this.activeBatch],
      sizeBytes: this.activeBatchSizeBytes
    };
  }

  private clearActiveBatch(): void {
    this.activeBatch = [];
    this.activeBatchSizeBytes = 0;
  }

  private stopTimer(): void {
    if (this.batchTimer) {
      clearTimeout(this.batchTimer);
      this.batchTimer = null;
    }
  }

  private enqueueBatch(): void {
    if (this.activeBatch.length === 0) return;

    const batch = this.createBatchFromActive();
    this.batchQueue.push(batch);
    this.clearActiveBatch();
  }

  private async processBatchQueue(): Promise<void> {
    if (this.batchQueue.length === 0 || this.isProcessingQueue) return;

    this.isProcessingQueue = true;

    while (this.batchQueue.length > 0) {
      const batch = this.batchQueue.shift()!;

      try {
        await this.config.sendFn(batch.events);
      } catch (error) {
        const errorObj = error instanceof Error ? error : new Error(String(error));
        this.batchQueue.unshift(batch);

        if (this.config.onError) {
          this.config.onError(errorObj, batch.events);
        }

        break;
      }
    }

    this.isProcessingQueue = false;
  }

  private sendBatch(): void {
    this.enqueueBatch();
    this.processBatchQueue();
  }

  enqueueEvent(event: eventWithTime): void {
    const eventSize = this.getEventSize(event);

    if (this.activeBatchSizeBytes + eventSize > this.config.maxBytes && this.activeBatch.length > 0) {
      this.stopTimer();
      this.sendBatch();
    }

    this.activeBatch.push(event);
    this.activeBatchSizeBytes += eventSize;

    if (this.activeBatch.length === 1) {
      this.batchTimer = setTimeout(() => {
        this.sendBatch();
      }, this.config.maxTimeMs);
    }
  }

  cleanup(): void {
    this.stopTimer();
    this.clearActiveBatch();
    this.batchQueue = [];
  }
}

// ============================================================================
// NETWORK MANAGER
// ============================================================================

class NetworkManager {
  private sessionManager: SessionManager;

  constructor(sessionManager: SessionManager) {
    this.sessionManager = sessionManager;
  }

  private async compressPayload(payload: string): Promise<Blob> {
    const blob = new Blob([payload], { type: 'application/json' });
    const cs = new CompressionStream('gzip');
    const compressedStream = blob.stream().pipeThrough(cs);
    return new Response(compressedStream).blob();
  }

  async sendBatch(batch: eventWithTime[], projectId: string, jwtToken: string): Promise<void> {
    const payload = JSON.stringify({
      events: batch,
      sessionId: this.sessionManager.getSessionId(),
      projectId: projectId,
    });

    const compressedBlob = await this.compressPayload(payload);

    const response = await fetch(INGESTION_SERVER_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Encoding": "gzip",
        "Authorization": `Bearer ${jwtToken}`
      },
      body: compressedBlob,
    });

    if (!response.ok) {
      throw new Error(`HTTP error! status: ${response.status}`);
    }

    await response.json();
  }
}

// ============================================================================
// RECORDER MANAGER
// ============================================================================

class RecorderManagerImpl implements RecorderManager {
  private sessionManager: SessionManagerImpl;
  private networkManager: NetworkManager;
  private batchQueue: BatchQueue | null = null;
  private currentRecorder: any = null;
  private config: RecordingConfig | null = null;

  constructor() {
    this.sessionManager = new SessionManagerImpl();
    this.networkManager = new NetworkManager(this.sessionManager);
    this.setupSessionExpiryHandler();
  }

  private setupSessionExpiryHandler(): void {
    // Override the session manager's onSessionExpired method
    (this.sessionManager as any).onSessionExpired = () => {
      this.restart();
    };
  }

  private createBatchQueue(): BatchQueue {
    if (!this.config) throw new Error('Recording config not set');

    return new BatchQueue({
      maxBytes: BATCH_MAX_BYTES,
      maxTimeMs: BATCH_MAX_TIME_MS,
      sendFn: async (batch) => {
        await this.networkManager.sendBatch(batch, this.config!.projectId, this.config!.jwtToken);
      }
    });
  }

  private createRecordingConfig() {
    if (!this.config) throw new Error('Recording config not set');

    return {
      emit: (event: eventWithTime) => {
        this.batchQueue?.enqueueEvent(event);
      },
      ...RECORDING_CONFIG,
    };
  }

  initialize(config: RecordingConfig): boolean {
    if (!config.projectId || !config.jwtToken) return false;

    this.config = config;
    this.batchQueue = this.createBatchQueue();
    this.sessionManager.startMonitoring();

    return true;
  }

  start(): void {
    if (!this.config || this.currentRecorder) return;

    this.currentRecorder = record(this.createRecordingConfig());
  }

  stop(): void {
    if (this.currentRecorder && typeof this.currentRecorder.stop === 'function') {
      this.currentRecorder.stop();
      this.currentRecorder = null;
    }
  }

  restart(): void {
    this.stop();
    this.batchQueue?.cleanup();
    this.sessionManager.clearSession();
    this.sessionManager.getSessionId(); // Create new session
    this.batchQueue = this.createBatchQueue();
    this.start();
  }

  cleanup(): void {
    this.stop();
    this.batchQueue?.cleanup();
    this.sessionManager.cleanup();
  }

  getSessionManager(): SessionManager {
    return this.sessionManager;
  }
}

// ============================================================================
// MAIN APPLICATION
// ============================================================================

class SkyWatchRecorder {
  private recorderManager: RecorderManagerImpl;

  constructor() {
    this.recorderManager = new RecorderManagerImpl();
    this.setupCleanup();
  }

  private setupCleanup(): void {
    if (typeof window !== 'undefined') {
      window.addEventListener('beforeunload', () => {
        this.recorderManager.cleanup();
      });
    }
  }

  initialize(): boolean {
    const token = JWTManager.getTokenFromScript();
    if (!token) return false;

    const projectId = JWTManager.getProjectIdFromToken(token);
    if (!projectId) return false;

    const config: RecordingConfig = {
      projectId,
      jwtToken: token
    };

    return this.recorderManager.initialize(config);
  }

  start(): void {
    if (this.initialize()) {
      this.recorderManager.start();
    }
  }

  getSessionManager(): SessionManager {
    return this.recorderManager.getSessionManager();
  }
}

// ============================================================================
// APPLICATION INITIALIZATION
// ============================================================================

const skyWatchRecorder = new SkyWatchRecorder();
skyWatchRecorder.start();