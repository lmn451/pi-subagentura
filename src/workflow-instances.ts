import { abortableWait } from "./abortable-wait";
export interface InstanceRequest {
  id: string;
  create: boolean;
}
export class MissingInstance extends Error {}
interface Slot<T> {
  session: T;
  binding: string;
  tail: Promise<void>;
  waiting: number;
}
// One pool per parent session. Never recycle an identity after an uncertain turn.
export class FlowInstances<T> {
  private readonly slots = new Map<string, Slot<T>>();
  constructor(private readonly create: () => T) {}
  async turn<R>(
    request: InstanceRequest,
    binding: string,
    signal: AbortSignal | undefined,
    work: (session: T) => Promise<R>,
  ): Promise<R> {
    signal?.throwIfAborted();
    const { id } = request;
    let slot = this.slots.get(id);
    if (request.create) {
      if (slot || this.slots.size >= 32)
        throw new Error("Flow instance conflict or capacity reached.");
      slot = {
        session: this.create(),
        binding,
        tail: Promise.resolve(),
        waiting: 0,
      };
      this.slots.set(id, slot);
    }
    if (!slot) throw new MissingInstance();
    if (slot.binding !== binding)
      throw new Error("Flow instance profile or workspace changed.");
    if (slot.waiting >= 64) throw new Error("Flow instance queue full.");
    const previous = slot.tail;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    // A cancelled waiter must not let its successor overtake the active turn.
    slot.tail = previous.then(() => gate);
    slot.waiting++;
    try {
      await abortableWait(previous, signal);
      if (request.create && signal?.aborted) this.slots.delete(id);
      signal?.throwIfAborted();
      if (this.slots.get(id) !== slot) throw new MissingInstance();
      try {
        const result = await work(slot.session);
        signal?.throwIfAborted();
        return result;
      } catch (error) {
        this.slots.delete(id);
        throw error;
      }
    } finally {
      slot.waiting--;
      release();
    }
  }
}
