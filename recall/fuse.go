package main

import (
	"bytes"
	"encoding/json"
	"sort"
	"strconv"
	"strings"
	"unicode"

	"golang.org/x/text/unicode/norm"
)

// rrfK is the constant of reciprocal rank fusion: a result at rank r adds 1/(rrfK+r).
const rrfK = 60

// A Work is one raw OpenAlex work, kept as the bytes OpenAlex sent. The Python backend parses
// works itself, so the service passes them through untouched: decoding into Go values and
// encoding again would change numbers (1000000 would come back as 1e+06).
type Work struct {
	Raw json.RawMessage
	RRF float64
}

// MarshalJSON writes the work with an added "_rrf" member, as retrieval.fuse does in Python.
func (w Work) MarshalJSON() ([]byte, error) {
	raw := bytes.TrimSpace(w.Raw)
	score := strconv.FormatFloat(w.RRF, 'g', -1, 64)
	if len(raw) < 2 || raw[0] != '{' || raw[len(raw)-1] != '}' {
		return nil, errNotAnObject
	}
	body := bytes.TrimSpace(raw[1 : len(raw)-1])
	out := make([]byte, 0, len(raw)+len(score)+10)
	out = append(out, '{')
	if len(body) > 0 {
		out = append(out, body...)
		out = append(out, ',')
	}
	out = append(out, `"_rrf":`...)
	out = append(out, score...)
	return append(out, '}'), nil
}

type fuseError string

func (e fuseError) Error() string { return string(e) }

const errNotAnObject = fuseError("a work is not a JSON object")

// workFields are the two members of a work the service reads.
type workFields struct {
	Title        *string  `json:"title"`
	CitedByCount *float64 `json:"cited_by_count"`
}

// Fuse merges ranked result lists with reciprocal rank fusion. Works with the same title (a
// preprint and its published version) are merged, keeping the first copy seen. Works come back
// ordered by score, and works with equal scores keep the order they were first seen in, as
// Python's stable sort keeps them in retrieval.fuse.
func Fuse(lists [][]json.RawMessage) []Work {
	type entry struct {
		raw   json.RawMessage
		score float64
	}
	var order []string
	byKey := map[string]*entry{}
	for _, results := range lists {
		for i, raw := range results {
			var fields workFields
			if json.Unmarshal(raw, &fields) != nil || fields.Title == nil {
				continue
			}
			key := TitleKey(*fields.Title)
			if key == "" {
				continue
			}
			e, seen := byKey[key]
			if !seen {
				e = &entry{raw: raw}
				byKey[key] = e
				order = append(order, key)
			}
			e.score += 1.0 / float64(rrfK+i+1)
		}
	}
	sort.SliceStable(order, func(a, b int) bool { return byKey[order[a]].score > byKey[order[b]].score })
	works := make([]Work, len(order))
	for i, key := range order {
		works[i] = Work{Raw: byKey[key].raw, RRF: byKey[key].score}
	}
	return works
}

// TitleKey is a normalized title: lower case, without accents, with every run of punctuation and
// spaces as one space. OpenAlex often lists a preprint and its published version as separate
// works with the same title; this key merges them.
//
// It must give the same key as retrieval.title_key in the Python backend, which compares its own
// keys with the order this service returns. testdata/parity.json holds keys computed by Python,
// and both test suites check it.
func TitleKey(title string) string {
	text := strings.ReplaceAll(title, `\n`, " ") // Some OpenAlex titles contain a literal "\n"
	var runes []rune
	for _, r := range norm.NFKD.String(text) {
		if norm.NFKD.PropertiesString(string(r)).CCC() == 0 { // Drop combining marks (accents)
			runes = append(runes, r)
		}
	}
	var b strings.Builder
	space := false
	for i, r := range runes {
		if !unicode.IsLetter(r) && !unicode.IsNumber(r) {
			space = true
			continue
		}
		if space && b.Len() > 0 {
			b.WriteByte(' ')
		}
		space = false
		b.WriteRune(lower(runes, i))
	}
	return b.String()
}

// lower is the lower case of runes[i] as Python's str.lower gives it. The two differ in one
// letter: a capital sigma at the end of a word becomes the final sigma.
func lower(runes []rune, i int) rune {
	if runes[i] != 'Σ' {
		return unicode.ToLower(runes[i])
	}
	cased := func(r rune) bool { return unicode.IsUpper(r) || unicode.IsLower(r) || unicode.IsTitle(r) }
	// Characters that case rules look through: marks, modifiers, and punctuation inside words
	ignorable := func(r rune) bool {
		return unicode.In(r, unicode.Mn, unicode.Me, unicode.Cf, unicode.Lm, unicode.Sk) ||
			strings.ContainsRune("'.:^`¨­¯´·¸‘’․‧", r)
	}
	before, after := false, false
	for j := i - 1; j >= 0; j-- {
		if !ignorable(runes[j]) {
			before = cased(runes[j])
			break
		}
	}
	for j := i + 1; j < len(runes); j++ {
		if !ignorable(runes[j]) {
			after = cased(runes[j])
			break
		}
	}
	if before && !after {
		return 'ς'
	}
	return 'σ'
}
