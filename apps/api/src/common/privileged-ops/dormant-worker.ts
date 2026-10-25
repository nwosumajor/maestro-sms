import { Worker, type Processor, type WorkerOptions } from "bullmq";

/**
 * The worker class the API installs: constructed (Nest wires every processor)
 * but never run, so the API takes no job from any queue. The worker process
 * keeps BullMQ's default class and runs them all.
 */
export class DormantWorker extends Worker {
  constructor(name: string, processor: string | Processor | null | undefined, opts: WorkerOptions) {
    super(name, processor ?? undefined, { ...opts, autorun: false });
  }
}
