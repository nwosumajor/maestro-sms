// =============================================================================
// The channel between the API and the privileged worker
// =============================================================================
// API side (`PrivilegedOpsClient`): installs the forwarder that `@RunsPrivileged`
// uses when this process does not hold the credential. A call is one BullMQ job
// on PRIVILEGED_OPS_QUEUE; the API waits on its completion.
//
// Worker side (`PrivilegedOpsProcessor`): runs the named operation — ONLY a
// name `@RunsPrivileged` registered — on its own instance of the service, inside
// the caller's request context (who is impersonating whom, for the audit log),
// and answers with the method's value or its error. It never throws to BullMQ:
// a retry would run a money operation twice. One attempt, always.
// =============================================================================

import { Global, Injectable, Logger, Module, OnModuleDestroy, OnModuleInit, ServiceUnavailableException } from "@nestjs/common";
import { ModuleRef } from "@nestjs/core";
import { BullModule, InjectQueue, Processor, WorkerHost } from "@nestjs/bullmq";
import { QueueEvents, type Job, type Queue } from "bullmq";
import { currentImpersonator, requestContext } from "../../auth/request-context";
import { redisConnection } from "../redis-connection";
import { decode, encode, errorToWire, wireToError, type WireError } from "./wire";
import { holdsPrivilegedCredential, privilegedOp, setPrivilegedForwarder, type PrivilegedOp } from "./runs-privileged";

export const PRIVILEGED_OPS_QUEUE = "privileged-ops";

interface OpJob {
  op: string;
  /** encode()d argument array. */
  args: string;
  /** The verified request's context, re-opened on the worker. */
  ctx: { impersonatedBy?: string };
}

type OpAnswer = { ok: true; value: unknown } | { ok: false; error: WireError };

/** Worker side: run ONE registered operation. Exported for the contract test. */
export async function runPrivilegedOp(moduleRef: Pick<ModuleRef, "get">, data: OpJob): Promise<string> {
  let answer: OpAnswer;
  try {
    const op = privilegedOp(data.op);
    // SECURITY: only what `@RunsPrivileged` registered. A name that is not a
    // registered operation is refused, never resolved some other way.
    if (!op) throw new ServiceUnavailableException(`"${data.op}" is not an operation the privileged worker runs.`);
    const instance = moduleRef.get(op.target as never, { strict: false });
    const args = decode<unknown[]>(data.args);
    if (!Array.isArray(args)) throw new TypeError("privileged operation arguments must be an array");
    const value = await requestContext.run({ impersonatedBy: data.ctx?.impersonatedBy }, () => op.method.apply(instance, args));
    answer = { ok: true, value };
  } catch (err) {
    answer = { ok: false, error: errorToWire(err) };
  }
  return encode(answer);
}

@Processor(PRIVILEGED_OPS_QUEUE, { concurrency: 8 })
export class PrivilegedOpsProcessor extends WorkerHost {
  private readonly logger = new Logger("PrivilegedOps");
  constructor(private readonly moduleRef: ModuleRef) {
    super();
  }
  async process(job: Job<OpJob>): Promise<string> {
    const out = await runPrivilegedOp(this.moduleRef, job.data);
    // A refusal (a 4xx) is the operation's ANSWER — a 404 for a school that
    // does not exist is the service working. Only what is not an answer is a
    // worker problem, and that is logged with its reason.
    const answer = decode<OpAnswer>(out);
    if (!answer.ok && !(answer.error.kind === "http" && answer.error.status < 500)) {
      this.logger.error(`privileged op ${job.data.op} failed: ${answer.error.kind === "http" ? `HTTP ${answer.error.status}` : answer.error.message}`);
    }
    return out;
  }
}

@Injectable()
export class PrivilegedOpsClient implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger("PrivilegedOps");
  private events: QueueEvents | null = null;

  constructor(@InjectQueue(PRIVILEGED_OPS_QUEUE) private readonly queue: Queue) {}

  onModuleInit(): void {
    // Only a process WITHOUT the credential forwards. One that holds it (the
    // worker, a single-process dev run) does the work itself.
    if (holdsPrivilegedCredential()) return;
    this.events = new QueueEvents(PRIVILEGED_OPS_QUEUE, { connection: redisConnection() });
    setPrivilegedForwarder((op, args) => this.call(op, args));
    this.logger.log("No privileged credential here: privileged operations are sent to the worker.");
  }

  async onModuleDestroy(): Promise<void> {
    setPrivilegedForwarder(null);
    await this.events?.close();
  }

  async call(op: PrivilegedOp, args: unknown[]): Promise<unknown> {
    const data: OpJob = { op: op.name, args: encode(args), ctx: { impersonatedBy: currentImpersonator() } };
    const job = await this.queue.add(op.name, data, {
      attempts: 1, // NEVER retried: a second run of a money operation is a second payment.
      removeOnComplete: { age: 600, count: 5_000 },
      removeOnFail: { age: 86_400 },
    });
    let text: string;
    try {
      text = (await job.waitUntilFinished(this.events!, op.timeoutMs)) as string;
    } catch (err) {
      const msg = String((err as Error)?.message ?? err);
      this.logger.error(`privileged op ${op.name} (job ${job.id}) did not answer: ${msg}`);
      // Honest about what is not known: the worker may still be running it.
      throw new ServiceUnavailableException(
        /timed out/i.test(msg)
          ? "The platform's back office did not answer in time. It may still finish — refresh before trying again."
          : "The platform's back office could not run this. Nothing should be assumed done — refresh before trying again.",
      );
    }
    const answer = decode<OpAnswer>(text);
    if (!answer.ok) throw wireToError(answer.error);
    return answer.value;
  }
}

@Global()
@Module({
  imports: [BullModule.registerQueue({ name: PRIVILEGED_OPS_QUEUE })],
  providers: [PrivilegedOpsClient, PrivilegedOpsProcessor],
  exports: [PrivilegedOpsClient],
})
export class PrivilegedOpsModule {}
