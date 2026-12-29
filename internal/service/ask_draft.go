package service

import (
	"encoding/json/jsontext"
	"encoding/json/v2"
	"strings"
	"unicode/utf8"
)

// A model streams fragments of one JSON object, not plain answer text.
// Only the answer value can be a string immediately following a colon.
// Validate its entire prefix before forwarding even the first character.
// The final, complete document still goes through ParseModelAnswer.
type answerDraft struct {
	emit                        func(string) error
	prefix                      []byte
	quoted, escaped, afterColon bool
	started, ended              bool
	tail                        string
	size                        int
}

func (d *answerDraft) push(part string) error {
	if d.ended {
		return nil
	}
	if !d.started {
		for i := 0; i < len(part); i++ {
			b := part[i]
			switch {
			case d.escaped:
				d.escaped = false
			case d.quoted:
				d.escaped = b == '\\'
				d.quoted = b != '"'
			case b == '"' && d.afterColon:
				// Close a temporary empty answer. This accepts evidence_ids
				// first, but rejects nested/unknown fields and malformed JSON.
				var header struct {
					Answer *string  `json:"answer"`
					IDs    []string `json:"evidence_ids"`
				}
				if json.Unmarshal(append(d.prefix, '"', '"', '}'), &header, json.RejectUnknownMembers(true)) != nil || header.Answer == nil {
					return ErrInvalidModelOutput
				}
				d.started = true
				d.prefix = nil
				return d.push(part[i+1:])
			case b == '"':
				d.quoted = true
			case b != ' ' && b != '\r' && b != '\n' && b != '\t':
				d.afterColon = b == ':'
			}
			d.prefix = append(d.prefix, b)
			if len(d.prefix) > askModelOutputByteLimit {
				return ErrInvalidModelOutput
			}
		}
		return nil
	}

	// Retain only an incomplete UTF-8 rune or JSON escape between chunks.
	s := d.tail + part
	d.tail = ""
	var text []byte
	for len(s) != 0 {
		if s[0] == '"' {
			d.ended = true
			break
		}
		if s[0] == '\\' {
			n := 2
			if len(s) >= 2 && s[1] == 'u' {
				n = 6
				if len(s) >= 4 && (s[2] == 'D' || s[2] == 'd') &&
					strings.ContainsRune("89AaBb", rune(s[3])) {
					n = 12 // a high surrogate needs the following low surrogate
				}
			}
			if len(s) < n {
				d.tail = s
				break
			}
			var err error
			text, err = jsontext.AppendUnquote(text, `"`+s[:n]+`"`)
			if err != nil {
				return ErrInvalidModelOutput
			}
			s = s[n:]
		} else {
			if !utf8.FullRuneInString(s) {
				d.tail = s
				break
			}
			r, n := utf8.DecodeRuneInString(s)
			if r < 0x20 || r == utf8.RuneError && n == 1 {
				return ErrInvalidModelOutput
			}
			text = append(text, s[:n]...)
			s = s[n:]
		}
		if len(text) > askAnswerByteLimit-d.size {
			return ErrInvalidModelOutput
		}
	}
	if len(text) == 0 {
		return nil
	}
	d.size += len(text)
	return d.emit(string(text))
}
