import { layoutCalls } from './callLayout'
import type { LayoutRequest } from './layout'

// Vite uses this basename for the emitted file. Keep it compatible with
// cmd/server/workbench.go's flat assets/<name>-<hash>.js allowlist.
self.onmessage = ({ data }: MessageEvent<LayoutRequest>) => {
  self.postMessage(layoutCalls(data))
}
