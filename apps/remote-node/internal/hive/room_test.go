package hive

import (
	"encoding/json"
	"math/rand"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

type conformanceAssertion struct {
	Path   string `json:"path"`
	Equals any    `json:"equals"`
}

type conformanceCase struct {
	Name         string                 `json:"name"`
	Records      []HiveRecord           `json:"records"`
	Assert       []conformanceAssertion `json:"assert"`
	Permutations int                    `json:"permutations"`
}

type conformanceFixture struct {
	Version int               `json:"version"`
	Cases   []conformanceCase `json:"cases"`
}

func readJSONPath(root any, dotted string) any {
	cur := root
	for _, key := range strings.Split(dotted, "/") {
		if cur == nil {
			return nil
		}
		switch x := cur.(type) {
		case map[string]any:
			val, ok := x[key]
			if !ok {
				return nil
			}
			cur = val
		case []any:
			idx, err := strconv.Atoi(key)
			if err != nil || idx < 0 || idx >= len(x) {
				return nil
			}
			cur = x[idx]
		default:
			return nil
		}
	}
	return cur
}

func TestRoomConformance(t *testing.T) {
	fixturePath := filepath.Join("..", "..", "..", "..", "packages", "hive", "src", "fixtures", "room-conformance.json")
	raw, err := os.ReadFile(fixturePath)
	if err != nil {
		t.Fatalf("read conformance fixture: %v", err)
	}
	var fixture conformanceFixture
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatalf("decode conformance fixture: %v", err)
	}

	for _, tc := range fixture.Cases {
		t.Run(tc.Name, func(t *testing.T) {
			state := ReduceRoom(tc.Records)
			b, err := json.Marshal(state)
			if err != nil {
				t.Fatalf("marshal state: %v", err)
			}
			var decoded any
			if err := json.Unmarshal(b, &decoded); err != nil {
				t.Fatalf("unmarshal state: %v", err)
			}
			for _, a := range tc.Assert {
				got := readJSONPath(decoded, a.Path)
				if StableStringify(got) != StableStringify(a.Equals) {
					t.Errorf("%s @ %s: got %s, want %s", tc.Name, a.Path, StableStringify(got), StableStringify(a.Equals))
				}
			}

			// Verify permutation invariance
			base := StableStringify(state)
			r := rand.New(rand.NewSource(int64(0xc0ffee + len(tc.Name))))
			rounds := tc.Permutations
			if rounds <= 0 {
				rounds = 6
			}
			for i := 0; i < rounds; i++ {
				perm := append([]HiveRecord(nil), tc.Records...)
				r.Shuffle(len(perm), func(a, b int) { perm[a], perm[b] = perm[b], perm[a] })
				got := StableStringify(ReduceRoom(perm))
				if got != base {
					t.Fatalf("permutation #%d diverged for %s", i, tc.Name)
				}
			}
		})
	}
}
