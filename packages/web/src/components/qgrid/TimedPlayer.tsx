import { useEffect, useRef, useState } from "react";

export type TimedWord = { text: string; start: number; end: number };

function findActiveWordIndex(words: TimedWord[] | undefined, time: number, hint: number): number {
  if (!words || words.length === 0 || time < 0) return -1;

  if (hint >= 0 && hint < words.length) {
    const current = words[hint];

    if (time >= current.start && time < current.end) return hint;
    const next = words[hint + 1];

    if (next && time >= next.start && time < next.end) return hint + 1;
  }

  return words.findIndex((word) => time >= word.start && time < word.end);
}

/**
 * Audio player with the timed words under it; the word being spoken is highlighted. The current
 * time is read every animation frame while playing, since timeupdate fires only about 4 times a
 * second and short words would be skipped; timeupdate still feeds it when frames are throttled.
 */
export function TimedPlayer({
  src,
  words,
  autoPlay,
  className = "h-8 w-full",
}: {
  src: string;
  words?: TimedWord[];
  autoPlay?: boolean;
  /** Classes for the audio element. */
  className?: string;
}) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const frame = useRef(0);
  const wordsRef = useRef(words);
  const activeIndexRef = useRef(-1);
  const [activeWordIndex, setActiveWordIndex] = useState(-1);

  useEffect(() => {
    wordsRef.current = words;

    if (!words || words.length === 0) {
      cancelAnimationFrame(frame.current);
      activeIndexRef.current = -1;
    }
  }, [words]);

  const highlightedWordIndex = words && words.length > 0 ? activeWordIndex : -1;

  const syncWordIndex = (time: number) => {
    const next = findActiveWordIndex(wordsRef.current, time, activeIndexRef.current);

    if (next !== activeIndexRef.current) {
      activeIndexRef.current = next;
      setActiveWordIndex(next);
    }
  };

  const stop = () => cancelAnimationFrame(frame.current);

  const tick = () => {
    const currentWords = wordsRef.current;

    if (!currentWords || currentWords.length === 0) return;
    syncWordIndex(audioRef.current?.currentTime ?? -1);
    frame.current = requestAnimationFrame(tick);
  };

  useEffect(() => () => cancelAnimationFrame(frame.current), []);

  return (
    <>
      {/* oxlint-disable-next-line jsx-a11y/media-has-caption -- the words are rendered under the player. */}
      <audio
        ref={audioRef}
        controls
        autoPlay={autoPlay}
        src={src}
        className={className}
        onPlay={() => {
          stop();

          if (wordsRef.current && wordsRef.current.length > 0) tick();
        }}
        onPause={stop}
        // Fallback when animation frames are throttled (hidden tab or webview).
        onTimeUpdate={(e) => {
          if (wordsRef.current && wordsRef.current.length > 0) {
            syncWordIndex(e.currentTarget.currentTime);
          }
        }}
        onEnded={() => {
          stop();

          if (activeIndexRef.current !== -1) {
            activeIndexRef.current = -1;
            setActiveWordIndex(-1);
          }
        }}
      />
      {words && words.length > 0 && (
        <p className="flex flex-wrap gap-x-0.5 gap-y-1 text-[13px] leading-relaxed">
          {words.map((word, i) => (
            <button
              key={i}
              type="button"
              // Clicking a word plays from its start.
              onClick={() => {
                const audio = audioRef.current;

                if (!audio) return;
                audio.currentTime = word.start;
                activeIndexRef.current = i;
                setActiveWordIndex(i);
                void audio.play();
              }}
              title={`${word.start.toFixed(2)}–${word.end.toFixed(2)}s · play from here`}
              className={`rounded px-1 transition-colors duration-75 ${
                highlightedWordIndex === i
                  ? "bg-sienna-500 text-white"
                  : "text-sand-700 hover:bg-sand-100"
              }`}
            >
              {word.text}
            </button>
          ))}
        </p>
      )}
    </>
  );
}
