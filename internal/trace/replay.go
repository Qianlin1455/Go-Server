package trace

import "fmt"

// Replay projects one session's ordered, already accepted events. Repeated
// delivery of an operation must be resolved before it reaches the projection.
// Invalid history returns no snapshot and identifies the first bad position.
func Replay(events []Event) (SessionState, error) {
	var p projection
	for i, event := range events {
		if err := p.advance(event); err != nil {
			return SessionState{}, fmt.Errorf("event %d (%s): %w", i+1, event.Type, err)
		}
	}
	return p.state, nil
}
