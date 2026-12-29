package trace

// StoredEvent decodes the separate columns of a previously accepted event.
// MySQL JSON may add whitespace, so only DecodeEvent limits the wire size.
// Replay performs domain validation in the normal projection path.
func StoredEvent(v int, op OperationID, kind EventType, payload string) (Event, error) {
	p, err := decodePayload(kind, []byte(payload))
	if err != nil {
		return Event{}, err
	}
	return Event{Version: v, OperationID: op, Type: kind, Payload: p}, nil
}
