// A host's method names (host.ts serves them), on their own so the
// phone's worklet can name them without loading the host.
export const HOST_PREFIX = 'pai/host/'
export const HOST_METHODS = ['Info', 'Folders', 'Models', 'Agents', 'CreateAgent', 'UpdateAgent', 'DeleteAgent', 'Send', 'Stop', 'NewChat', 'History', 'Events', 'Approve', 'Answer', 'Diff', 'DiffSize', 'SetPush'] as const
