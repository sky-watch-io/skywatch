import { record } from '@rrweb/record';
import type { eventWithTime } from '@rrweb/types';

// Configuration
const INGESTION_SERVER_ENDPOINT = import.meta.env.INGESTION_SERVER_ENDPOINT || 'http://localhost:8787';

// Type for batch objects
interface Batch {
  events: eventWithTime[];
  sizeBytes: number;
}

// Configuration type
interface BatchQueueConfig {
  maxBytes: number;
  maxTimeMs: number;
  sendFn: (batch: eventWithTime[]) => Promise<void>;
  onError?: (error: Error, batch: eventWithTime[]) => void;
}

// BatchQueue class to handle batching and sending events
class BatchQueue {
  private config: BatchQueueConfig;
  private activeBatch: eventWithTime[] = [];
  private activeBatchSizeBytes = 0;
  private batchTimer: NodeJS.Timeout | null = null;
  private isProcessingQueue = false;
  private batchQueue: Batch[] = [];

  constructor(config: BatchQueueConfig) {
    this.config = config;
  }

  private getEventSize(event: eventWithTime): number {
    return new TextEncoder().encode(JSON.stringify(event)).length;
  }

  private createBatchFromActive(): Batch {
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
    if (this.activeBatch.length === 0) {
      return;
    }

    const batch = this.createBatchFromActive();
    this.batchQueue.push(batch);
    this.clearActiveBatch();
  }

  private async processBatchQueue(): Promise<void> {
    if (this.batchQueue.length === 0 || this.isProcessingQueue) {
      return;
    }

    this.isProcessingQueue = true;

    while (this.batchQueue.length > 0) {
      const batch = this.batchQueue.shift()!;

      try {
        await this.config.sendFn(batch.events);
      } catch (error) {
        const errorObj = error instanceof Error ? error : new Error(String(error));

        // Requeue the failed batch at the front of the queue
        this.batchQueue.unshift(batch);

        if (this.config.onError) {
          this.config.onError(errorObj, batch.events);
        } else {
          console.error('Failed to send batch, requeuing:', errorObj);
        }

        // Exit the processing loop to avoid infinite retry loops
        // The batch will be retried on the next call to processBatchQueue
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

    // Check if adding this event would exceed the size limit
    if (this.activeBatchSizeBytes + eventSize > this.config.maxBytes && this.activeBatch.length > 0) {
      this.stopTimer();
      this.sendBatch();
    }

    // Add event to active batch
    this.activeBatch.push(event);
    this.activeBatchSizeBytes += eventSize;

    // Start timer if this is the first event in the batch
    if (this.activeBatch.length === 1) {
      this.batchTimer = setTimeout(() => {
        this.sendBatch();
      }, this.config.maxTimeMs);
    }
  }
}

// Function to get or create a session ID
function getSessionId(): string {
  let sessionId = sessionStorage.getItem('rrweb_session_id');
  if (!sessionId) {
    sessionId = crypto.randomUUID();
    sessionStorage.setItem('rrweb_session_id', sessionId);
  }
  return sessionId;
}

// Create the batch queue with the desired configuration
const q = new BatchQueue({
  maxBytes: 800 * 1024, // 800KB
  maxTimeMs: 10 * 1000, // 10 seconds
  sendFn: async (batch) => {
    // Prepare the payload
    const payload = JSON.stringify({
      events: batch,
      sessionId: getSessionId(),
    });

    // Create a blob from the JSON payload
    const blob = new Blob([payload], { type: 'application/json' });

    // 1. Create a CompressionStream (gzip)
    const cs = new CompressionStream('gzip');

    // 2. Pipe the blob's stream through the compression stream
    const compressedStream = blob.stream().pipeThrough(cs);

    // 3. Convert the resulting stream back into a Blob
    const compressedBlob = await new Response(compressedStream).blob();

    // Send via fetch with compressed body
    const response = await fetch(INGESTION_SERVER_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Encoding": "gzip"
      },
      body: compressedBlob,
    });

    if (!response.ok) {
      throw new Error(`HTTP error! status: ${response.status}`);
    }

    await response.json();
  }
});

// Recording configuration
const recordingConfig = {
  emit(event: eventWithTime) {
    q.enqueueEvent(event);
  },
  // Capture additional metadata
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

// Start recording
record(recordingConfig);