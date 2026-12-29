package service

import (
	"errors"
	"strings"
	"testing"
)

func TestAnswerDraftFragmentation(t *testing.T) {
	for _, protocol := range []string{
		"{\"answer\":\"中文\\n\\\"yes\\\" \\\\ \\t\\u0041\\ud83d\\uDCA1\",\"evidence_ids\":[\"private-id\"]}",
		" { \"evidence_ids\" : [\"private-id\", \"colon:\\\"answer\\\":\\\"bait\"] , \"ans\\u0077er\" : \"first / second 💡\" }",
	} {
		parsed, err := ParseModelAnswer(protocol)
		if err != nil {
			t.Fatal(err)
		}
		for n := 1; n <= len(protocol); n++ {
			var got strings.Builder
			p := answerDraft{emit: func(text string) error {
				if text == "" || !strings.HasPrefix(parsed.Answer, got.String()+text) {
					t.Fatalf("leaked protocol metadata at chunk size %d", n)
				}
				got.WriteString(text)
				return nil
			}}
			for i := 0; i < len(protocol); i += n {
				if err := p.push(protocol[i:min(i+n, len(protocol))]); err != nil {
					t.Fatalf("fragment size %d offset %d: %v", n, i, err)
				}
			}
			if got.String() != parsed.Answer {
				t.Fatalf("draft differs from final text at chunk size %d", n)
			}
		}
	}
}

func TestAnswerDraftRejectsInvalidInput(t *testing.T) {
	for _, input := range []string{
		"{\"answer\":\"\\q\"}", "{\"nested\":{\"answer\":\"hidden\"}}",
		"{\"evidence_ids\":\"hidden\"}", "{\"answer\":\"\\ud800\\u0041\"}",
		"{\"answer\":\"" + strings.Repeat("x", askAnswerByteLimit+1) + "\"}",
	} {
		p := answerDraft{emit: func(string) error { t.Fatal("unexpected draft"); return nil }}
		if !errors.Is(p.push(input), ErrInvalidModelOutput) {
			t.Fatal("invalid fragment accepted")
		}
	}
	errStop := errors.New("writer stopped")
	p := answerDraft{emit: func(string) error { return errStop }}
	if !errors.Is(p.push("{\"answer\":\"draft"), errStop) {
		t.Fatal("writer error did not stop streaming")
	}
}
