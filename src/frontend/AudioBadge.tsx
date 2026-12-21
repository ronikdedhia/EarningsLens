// 2026-12-21: marks a quarter analysed from the call's audio recording (provisional; replaced
// when the official written transcript is filed). Backend fields: fromAudio on quarters,
// citations, red flags and promises.
export default function AudioBadge() {
  return (
    <span
      title="Transcribed from the call's audio recording; replaced when the official transcript is filed"
      className="text-[10px] px-1.5 py-0.5 rounded-md whitespace-nowrap"
      style={{ background: 'rgba(56,189,248,0.1)', color: '#7dd3fc', border: '1px solid rgba(56,189,248,0.25)' }}
    >
      from audio
    </span>
  );
}
