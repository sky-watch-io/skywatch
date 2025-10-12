import { Hono } from 'hono'
import { cors } from 'hono/cors'
import type { eventWithTime } from '@rrweb/types';

type RequestData = {
  events: eventWithTime[],
  sessionId: string
}

const app = new Hono<{ Bindings: CloudflareBindings }>()

app.use('/*', cors())
app.post('/', async (c) => {
  try {

    if (c.req.raw.body) {
      const decompressionStream = new DecompressionStream('gzip')
      const decompressedStream = c.req.raw.body.pipeThrough(decompressionStream)
      const data: RequestData = await new Response(decompressedStream).json()
      // Send data to the pipeline stream
      await c.env.SKYWATCH_INGESTION_PIPELINE_STREAM.send(data.events.map(event => ({
        project_id: "test_id",
        session_id: data.sessionId,
        timestamp: event.timestamp,
        event_type: event.type,
        event_data: event
      })))
    }

    return c.json({
      success: true,
      message: 'Data ingested into pipeline successfully'
    })
  } catch (error) {
    console.error('Error processing request:', error)
    return c.json({
      success: false,
      error: 'Failed to process request'
    }, 500)
  }
})

export default app
