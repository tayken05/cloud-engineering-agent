import "server-only";

// No authoritative collection exists yet. A future reader must load the
// authenticated owner's current snapshot on each call, including withdrawals.
export const readCurrentCreativeReferences: (ownerId: string) => unknown = () => null;
