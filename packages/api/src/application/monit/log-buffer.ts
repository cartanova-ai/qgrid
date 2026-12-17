import { type LogRecord, type Sink } from "@logtape/logtape";

/**
 * 재시작하면 초기화되는 Monit 로그 버퍼.
 * timestamp/processStartedAt은 web의 dateReviver 변환을 피하고 동등성 비교를 유지하도록 epoch ms를 쓴다.
 */
const DEFAULT_CAPACITY = 2_000;
const DEFAULT_MAX_TEXT_LENGTH = 4_000;

// 표시 전용 wire 레코드. properties/원본 값은 버퍼에 싣지 않는다(allowlist).
export interface MonitLogEntry {
  seq: number;
  timestamp: number;
  level: string;
  category: string[];
  text: string;
}

export interface MonitLogChunk {
  entries: MonitLogEntry[];
  nextCursor: number;
  // 호출자의 커서가 eviction 에 밀려 유실된 라인 수. 0 이면 공백 없음.
  dropped: number;
}

// logtape message 배열은 홀수 길이 — 짝수 인덱스가 템플릿 텍스트(문자열), 홀수가 보간 값.
function flattenMessage(record: LogRecord): string {
  const { message } = record;
  let out = "";

  for (let index = 0; index < message.length; index += 1) {
    const part = message[index];

    const isString =
      part !== null &&
      part !== undefined &&
      Object.prototype.toString.call(part) === "[object String]" &&
      Object(part) !== part;

    if (isString) {
      out += String(part);
    } else if (index % 2 !== 0) {
      if (part instanceof Error) {
        out += part.message;
      } else {
        try {
          out += JSON.stringify(part) ?? String(part);
        } catch {
          out += String(part);
        }
      }
    }
  }

  return out;
}

export class MonitLogBuffer {
  readonly processStartedAt = Date.now();
  private readonly ring: Array<MonitLogEntry | undefined>;
  private head = 0;
  private count = 0;
  nextSeq = 1;

  constructor(
    readonly capacity = DEFAULT_CAPACITY,
    readonly maxTextLength = DEFAULT_MAX_TEXT_LENGTH,
  ) {
    this.ring = Array.from({ length: capacity }, () => undefined);
  }

  get entries(): MonitLogEntry[] {
    return this.sliceEntries(0, this.count);
  }

  private entryAt(logicalIndex: number): MonitLogEntry | undefined {
    if (logicalIndex < 0 || logicalIndex >= this.count) return undefined;

    return this.ring[(this.head + logicalIndex) % this.capacity];
  }

  private sliceEntries(start: number, end: number): MonitLogEntry[] {
    const clampedStart = Math.max(0, start);
    const clampedEnd = Math.min(this.count, end);
    const out: MonitLogEntry[] = [];

    for (let i = clampedStart; i < clampedEnd; i += 1) {
      const entry = this.entryAt(i);

      if (entry) out.push(entry);
    }

    return out;
  }

  push(record: LogRecord): void {
    try {
      let text = flattenMessage(record);

      if (text.length > this.maxTextLength) {
        text = `${text.slice(0, this.maxTextLength)}…`;
      }

      const entry: MonitLogEntry = {
        seq: this.nextSeq++,
        timestamp: record.timestamp,
        level: record.level,
        category: [...record.category],
        text,
      };

      if (this.capacity <= 0) return;

      if (this.count < this.capacity) {
        this.ring[(this.head + this.count) % this.capacity] = entry;
        this.count += 1;
      } else {
        this.ring[this.head] = entry;
        this.head = (this.head + 1) % this.capacity;
      }
    } catch {
      // 로그 캡처 실패는 조용히 무시 — 로깅 경로를 절대 방해하지 않는다.
    }
  }

  // cursor 미지정이면 최근 엔트리부터 반환한다.
  after(cursor: number | undefined, limit: number): MonitLogChunk {
    const latestSeq = this.nextSeq - 1;
    const oldestSeq = this.entryAt(0)?.seq ?? this.nextSeq;

    if (cursor === undefined) {
      const entries = limit <= 0 ? [] : this.sliceEntries(this.count - limit, this.count);

      return {
        entries,
        nextCursor: entries.at(-1)?.seq ?? latestSeq,
        dropped: 0,
      };
    }

    // 이전 프로세스의 커서 등 미래 커서는 방어적으로 현재 tail 로 재동기화한다.
    if (cursor > latestSeq) {
      return { entries: [], nextCursor: latestSeq, dropped: 0 };
    }

    const dropped = Math.max(oldestSeq - cursor - 1, 0);
    const startIndex = Math.max(0, cursor - oldestSeq + 1);

    const entries =
      startIndex >= this.count || limit <= 0
        ? []
        : this.sliceEntries(startIndex, startIndex + limit);

    return {
      entries,
      nextCursor: entries.at(-1)?.seq ?? cursor + dropped,
      dropped,
    };
  }
}

export const monitLogBuffer = new MonitLogBuffer();

export const monitLogSink: Sink = (record) => {
  monitLogBuffer.push(record);
};
