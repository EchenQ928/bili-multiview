"""Read the timeline identifier from the FLV being decoded, not a room lookup."""


def relay_id(container):
    # The local relay writes this AMF field even for the audio-only variant.
    # Archive files and decoder fixtures can have no relay metadata.
    raw = container.metadata.get("relayId")
    if raw is None:
        return None
    value = int(raw)
    if not 0 < value <= 0xffffffff:
        raise ValueError("Invalid relay timeline")
    return value
