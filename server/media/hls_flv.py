"""Remux a validated, continuous H.264/AAC fMP4 input, without network I/O."""

import sys

import av


def run():
    opts = {
        "probesize": "262144",
        "analyzeduration": "400000",
        "enable_drefs": "0",
        "use_absolute_path": "0",
    }
    with av.open(sys.stdin.buffer, "r", format="mov", options=opts) as src:
        tracks = [s for s in src.streams if s.type in ("video", "audio")]
        if sorted(s.codec_context.name for s in tracks) != ["aac", "h264"]:
            raise ValueError("Expected one H.264 and one AAC stream")
        mux_opts = {"flvflags": "no_duration_filesize", "flush_packets": "1"}
        with av.open(sys.stdout.buffer, "w", format="flv", options=mux_opts) as out:
            streams = {s.index: out.add_stream_from_template(s) for s in tracks}
            for pkt in src.demux(*tracks):
                if pkt.dts is None or pkt.stream.index not in streams:
                    continue
                pkt.stream = streams[pkt.stream.index]
                out.mux(pkt)


if __name__ == "__main__":
    try:
        run()
    except (av.FFmpegError, ValueError, OSError, EOFError):
        sys.exit(1)
