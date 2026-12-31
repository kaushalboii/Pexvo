// Browser codec & streaming capability probe (inspired by Webtor's decode-probe).

export async function probeBrowserCodecs() {
  const v = document.createElement('video');
  const mse = typeof window.MediaSource === 'function'
    ? window.MediaSource
    : typeof window.ManagedMediaSource === 'function'
      ? window.ManagedMediaSource
      : null;

  const canPlay = (type) => {
    try {
      const r = v.canPlayType(type);
      return r === 'probably' || r === 'maybe';
    } catch {
      return false;
    }
  };

  const canMse = (type) => {
    try {
      return Boolean(mse && mse.isTypeSupported(type));
    } catch {
      return false;
    }
  };

  const codecs = [
    { key: 'h264', label: 'H.264 / AVC', mime: 'video/mp4; codecs="avc1.640028"' },
    { key: 'hevc', label: 'HEVC / H.265', mime: 'video/mp4; codecs="hvc1.1.6.L120.90"' },
    { key: 'av1', label: 'AV1', mime: 'video/mp4; codecs="av01.0.08M.08"' },
    { key: 'vp9', label: 'VP9', mime: 'video/webm; codecs="vp09.00.10.08"' },
    { key: 'aac', label: 'AAC Audio', mime: 'audio/mp4; codecs="mp4a.40.2"' },
    { key: 'opus', label: 'Opus Audio', mime: 'audio/webm; codecs="opus"' },
    { key: 'ac3', label: 'AC-3 / Dolby', mime: 'audio/mp4; codecs="ac-3"' },
    { key: 'hls', label: 'Native HLS', mime: 'application/vnd.apple.mpegurl' },
  ];

  const results = codecs.map((c) => ({
    key: c.key,
    label: c.label,
    native: canPlay(c.mime),
    mse: canMse(c.mime),
  }));

  if (navigator.mediaCapabilities?.decodingInfo) {
    try {
      const info = await navigator.mediaCapabilities.decodingInfo({
        type: 'file',
        video: {
          contentType: 'video/mp4; codecs="hvc1.1.6.L120.90"',
          width: 1920,
          height: 1080,
          bitrate: 8_000_000,
          framerate: 24,
        },
      });
      const hevc = results.find((r) => r.key === 'hevc');
      if (hevc) {
        hevc.smooth = Boolean(info.smooth);
        hevc.powerEfficient = Boolean(info.powerEfficient);
      }
    } catch {
      // Ignore unsupported decodingInfo probe
    }
  }

  return {
    mseType: typeof window.MediaSource === 'function' ? 'MSE' : typeof window.ManagedMediaSource === 'function' ? 'MMS' : 'None',
    codecs: results,
    recommendedMode(fileName = '') {
      const ext = fileName.toLowerCase().split('.').pop();
      if (['mp4', 'm4v', 'webm', 'ogv', 'mov'].includes(ext)) {
        return { mode: 'direct', label: 'Direct Range Stream', reason: 'Zero-copy HTTP 206' };
      }
      if (['mkv', 'avi', 'wmv', 'flv', 'ts', 'm2ts'].includes(ext)) {
        return { mode: 'transcode', label: 'Live FFmpeg fMP4', reason: 'Container/audio remux' };
      }
      return { mode: 'download', label: 'Direct Download', reason: 'Non-video file' };
    },
  };
}
