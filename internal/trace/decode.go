package trace

import (
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"fmt"
)

var (
	ErrInvalidEvent  = errors.New("invalid trace event")
	ErrEventTooLarge = errors.New("trace event exceeds 32 KiB")
)

// Optional fields may be omitted. Reject null before it can turn into a Go
// zero value, then let the default decoder handle every other JSON kind.
var rejectNull = json.WithUnmarshalers(json.UnmarshalFromFunc(func(d *jsontext.Decoder, _ any) error {
	if d.PeekKind() == jsontext.KindNull {
		return errors.New("null is not allowed")
	}
	return errors.ErrUnsupported
}))

// DecodeEvent reads exactly one report. The payload may precede type in JSON.
func DecodeEvent(data []byte) (Event, error) {
	if len(data) > MaxEventBytes {
		return Event{}, ErrEventTooLarge
	}
	var raw struct {
		Version     int            `json:"v"`
		OperationID OperationID    `json:"operation_id"`
		Type        EventType      `json:"type"`
		Payload     jsontext.Value `json:"payload"`
	}
	// json/v2 requires a single value, rejects duplicate keys and matches
	// field names case-sensitively. Reject unknown fields at both levels.
	if err := json.Unmarshal(data, &raw, json.RejectUnknownMembers(true)); err != nil {
		return Event{}, fmt.Errorf("%w: %v", ErrInvalidEvent, err)
	}
	if raw.Version != ProtocolVersion {
		return Event{}, fmt.Errorf("%w: v must be %d", ErrInvalidEvent, ProtocolVersion)
	}
	if !validOperationID(raw.OperationID) {
		return Event{}, fmt.Errorf("%w: operation_id must be nonblank ASCII, at most %d bytes", ErrInvalidEvent, MaxOperationIDLength)
	}
	if raw.Payload.Kind() != jsontext.KindBeginObject {
		return Event{}, fmt.Errorf("%w: payload must be an object", ErrInvalidEvent)
	}
	payload, err := decodePayload(raw.Type, raw.Payload)
	if err != nil {
		return Event{}, err
	}
	if err := payload.validate(); err != nil {
		return Event{}, fmt.Errorf("%w: payload.%v", ErrInvalidEvent, err)
	}
	return Event{
		Version: raw.Version, OperationID: raw.OperationID,
		Type: payload.eventType(), Payload: payload,
	}, nil
}

func decodePayload(kind EventType, data jsontext.Value) (Payload, error) {
	switch kind {
	case EventSessionStarted:
		return decodeAs[SessionStarted](data)
	case EventNodeAdded:
		return decodeAs[NodeAdded](data)
	case EventEdgeAdded:
		return decodeAs[EdgeAdded](data)
	case EventNodeStatusChanged:
		return decodeAs[NodeStatusChanged](data)
	case EventCheckReported:
		return decodeAs[CheckReported](data)
	case EventSessionFinished:
		return decodeAs[SessionFinished](data)
	default:
		return nil, fmt.Errorf("%w: unknown type", ErrInvalidEvent)
	}
}

func decodeAs[T Payload](data jsontext.Value) (Payload, error) {
	var p T
	if err := json.Unmarshal(data, &p, json.RejectUnknownMembers(true), rejectNull); err != nil {
		var field *json.SemanticError
		if p.eventType() == EventSessionStarted && errors.Is(err, json.ErrUnknownName) &&
			errors.As(err, &field) && field.JSONPointer == "/import_job_id" {
			return nil, fmt.Errorf("%w: payload.import_job_id is not supported in P1", ErrInvalidEvent)
		}
		return nil, fmt.Errorf("%w: payload: %v", ErrInvalidEvent, err)
	}
	return p, nil
}
