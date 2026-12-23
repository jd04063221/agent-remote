package hive

import (
	"encoding/json"
	"sort"
	"strings"
)

// Lamport represents [clock, node] logical timestamp.
type Lamport [2]any

func (l Lamport) Clock() int64 {
	switch v := l[0].(type) {
	case float64:
		return int64(v)
	case int:
		return int64(v)
	case int64:
		return v
	case json.Number:
		n, _ := v.Int64()
		return n
	default:
		return 0
	}
}

func (l Lamport) Node() string {
	s, _ := l[1].(string)
	return s
}

func compareLamport(a, b Lamport) int {
	if a.Clock() != b.Clock() {
		if a.Clock() < b.Clock() {
			return -1
		}
		return 1
	}
	return strings.Compare(a.Node(), b.Node())
}

func compareRecordOrder(a, b HiveRecord) int {
	if c := compareLamport(a.At, b.At); c != 0 {
		return c
	}
	return strings.Compare(a.ID, b.ID)
}

// HiveRecord mirrors packages/hive/src/types.ts.
type HiveRecord struct {
	ID       string           `json:"id"`
	At       Lamport          `json:"at"`
	Time     string           `json:"time"`
	By       string           `json:"by"`
	Type     string           `json:"type"`
	Title    string           `json:"title,omitempty"`
	Cwd      *string          `json:"cwd,omitempty"`
	Each     *bool            `json:"each,omitempty"`
	Seat     *SeatInit        `json:"seat,omitempty"`
	SeatID   string           `json:"seatId,omitempty"`
	Mode     string           `json:"mode,omitempty"`
	Patch    *SeatRebindPatch `json:"patch,omitempty"`
	Text     string           `json:"text,omitempty"`
	To       []string         `json:"to,omitempty"`
	About    string           `json:"about,omitempty"`
	Start    bool             `json:"start,omitempty"`
	Files    []RoomFileRef    `json:"files,omitempty"`
	Task     *TaskInit        `json:"task,omitempty"`
	TaskID   string           `json:"taskId,omitempty"`
	On       string           `json:"on,omitempty"`
	Change   *TaskChange      `json:"change,omitempty"`
	Ask      *AskInit         `json:"ask,omitempty"`
	AskID    string           `json:"askId,omitempty"`
	OptionID string           `json:"optionId,omitempty"`
	Paused   bool             `json:"paused,omitempty"`
	Reason   string           `json:"reason,omitempty"`
	Note     string           `json:"note,omitempty"`
	Summary  *string          `json:"summary,omitempty"`
	Count    *int             `json:"count,omitempty"`
}

type RoomFileRef struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	MediaType string `json:"mediaType"`
	Size      int64  `json:"size"`
	Width     int    `json:"width,omitempty"`
	Height    int    `json:"height,omitempty"`
	Host      string `json:"host"`
}

type MadeFile struct {
	Path string `json:"path"`
	Size int64  `json:"size"`
	Host string `json:"host"`
}

type SeatInit struct {
	ID        string `json:"id"`
	Agent     string `json:"agent"`
	Node      string `json:"node"`
	Label     string `json:"label,omitempty"`
	Name      string `json:"name,omitempty"`
	Cwd       string `json:"cwd,omitempty"`
	Mode      string `json:"mode,omitempty"`
	Model     string `json:"model,omitempty"`
	Effort    string `json:"effort,omitempty"`
	ProfileID string `json:"profileId,omitempty"`
	HostID    string `json:"hostId,omitempty"`
	ThreadID  string `json:"threadId,omitempty"`
}

type SeatRebindPatch struct {
	Agent     *string         `json:"agent,omitempty"`
	Node      *string         `json:"node,omitempty"`
	Label     *string         `json:"label,omitempty"`
	Name      *string         `json:"name,omitempty"`
	Cwd       json.RawMessage `json:"cwd,omitempty"`
	Mode      json.RawMessage `json:"mode,omitempty"`
	Model     json.RawMessage `json:"model,omitempty"`
	Effort    json.RawMessage `json:"effort,omitempty"`
	ProfileID json.RawMessage `json:"profileId,omitempty"`
	HostID    json.RawMessage `json:"hostId,omitempty"`
	ThreadID  json.RawMessage `json:"threadId,omitempty"`
}

type TaskInit struct {
	ID      string   `json:"id"`
	Title   string   `json:"title"`
	Details string   `json:"details,omitempty"`
	Steps   []string `json:"steps,omitempty"`
	Needs   []string `json:"needs,omitempty"`
	For     string   `json:"for,omitempty"`
}

type TaskCheck struct {
	Name  string `json:"name"`
	State string `json:"state"`
}

type TaskReport struct {
	Summary   *string     `json:"summary,omitempty"`
	Changed   []string    `json:"changed,omitempty"`
	Checks    []TaskCheck `json:"checks,omitempty"`
	Remaining []string    `json:"remaining,omitempty"`
}

type TaskChange struct {
	State     string          `json:"state,omitempty"`
	Seat      json.RawMessage `json:"seat,omitempty"`
	StepIndex *int            `json:"stepIndex,omitempty"`
	Steps     []string        `json:"steps,omitempty"`
	Made      []string        `json:"made,omitempty"`
	MadeFiles []MadeFile      `json:"madeFiles,omitempty"`
	Report    *TaskReport     `json:"report,omitempty"`
	Note      *string         `json:"note,omitempty"`
	Question  *string         `json:"question,omitempty"`
	Options   []string        `json:"options,omitempty"`
	Answer    *string         `json:"answer,omitempty"`
	Why       *string         `json:"why,omitempty"`
}

type AskOption struct {
	ID    string `json:"id"`
	Label string `json:"label"`
	Kind  string `json:"kind,omitempty"`
}

type AskInit struct {
	ID      string      `json:"id"`
	Kind    string      `json:"kind"`
	Title   string      `json:"title"`
	Text    string      `json:"text,omitempty"`
	Options []AskOption `json:"options,omitempty"`
	Free    bool        `json:"free,omitempty"`
	TaskID  string      `json:"taskId,omitempty"`
}

type Seat struct {
	ID        string `json:"id"`
	Agent     string `json:"agent"`
	Node      string `json:"node"`
	Label     string `json:"label,omitempty"`
	Name      string `json:"name,omitempty"`
	Cwd       string `json:"cwd,omitempty"`
	Mode      string `json:"mode,omitempty"`
	Model     string `json:"model,omitempty"`
	Effort    string `json:"effort,omitempty"`
	ProfileID string `json:"profileId,omitempty"`
	HostID    string `json:"hostId,omitempty"`
	ThreadID  string `json:"threadId,omitempty"`
}

type TaskChangeRecord struct {
	RecordID string     `json:"recordId"`
	By       string     `json:"by"`
	At       Lamport    `json:"at"`
	Change   TaskChange `json:"change"`
	Applied  bool       `json:"applied"`
}

type TaskOtherFinish struct {
	RecordID string      `json:"recordId"`
	By       string      `json:"by"`
	At       Lamport     `json:"at"`
	Summary  string      `json:"summary,omitempty"`
	Made     []string    `json:"made,omitempty"`
	Report   *TaskReport `json:"report,omitempty"`
}

type Task struct {
	ID              string             `json:"id"`
	Title           string             `json:"title"`
	Details         string             `json:"details,omitempty"`
	Steps           []string           `json:"steps"`
	Needs           []string           `json:"needs"`
	For             string             `json:"for,omitempty"`
	By              string             `json:"by,omitempty"`
	State           string             `json:"state"`
	Seat            string             `json:"seat,omitempty"`
	Since           string             `json:"since,omitempty"`
	StepIndex       int                `json:"stepIndex"`
	Made            []string           `json:"made"`
	MadeFiles       []MadeFile         `json:"madeFiles,omitempty"`
	Report          *TaskReport        `json:"report,omitempty"`
	Note            string             `json:"note,omitempty"`
	Question        string             `json:"question,omitempty"`
	Options         []string           `json:"options,omitempty"`
	Answer          string             `json:"answer,omitempty"`
	Why             string             `json:"why,omitempty"`
	CurrentRecordID string             `json:"currentRecordId"`
	UpdatedAt       Lamport            `json:"updatedAt"`
	History         []TaskChangeRecord `json:"history"`
	Others          []TaskOtherFinish  `json:"others"`
}

type RoomMessage struct {
	RecordID string        `json:"recordId"`
	By       string        `json:"by"`
	At       Lamport       `json:"at"`
	Time     string        `json:"time"`
	Text     string        `json:"text"`
	To       []string      `json:"to,omitempty"`
	About    string        `json:"about,omitempty"`
	Start    bool          `json:"start,omitempty"`
	SeatID   string        `json:"seatId,omitempty"`
	Files    []RoomFileRef `json:"files,omitempty"`
	Kind     string        `json:"kind"`
}

type IgnoredAnswer struct {
	RecordID string  `json:"recordId"`
	By       string  `json:"by"`
	At       Lamport `json:"at"`
}

type Ask struct {
	ID               string          `json:"id"`
	Kind             string          `json:"kind"`
	Title            string          `json:"title"`
	Text             string          `json:"text,omitempty"`
	Options          []AskOption     `json:"options"`
	Free             bool            `json:"free"`
	TaskID           string          `json:"taskId,omitempty"`
	By               string          `json:"by,omitempty"`
	AnsweredBy       string          `json:"answeredBy,omitempty"`
	AnsweredAt       *Lamport        `json:"answeredAt,omitempty"`
	AnsweredRecordID string          `json:"answeredRecordId,omitempty"`
	OptionID         string          `json:"optionId,omitempty"`
	AnswerText       string          `json:"answerText,omitempty"`
	IgnoredAnswers   []IgnoredAnswer `json:"ignoredAnswers"`
}

type FinishedState struct {
	By      string  `json:"by"`
	At      Lamport `json:"at"`
	Summary string  `json:"summary,omitempty"`
	Count   *int    `json:"count,omitempty"`
}

type RoomState struct {
	Title          string         `json:"title"`
	Cwd            string         `json:"cwd,omitempty"`
	Each           bool           `json:"each"`
	Paused         bool           `json:"paused"`
	PausedReason   string         `json:"pausedReason,omitempty"`
	Deleted        bool           `json:"deleted"`
	Seats          []Seat         `json:"seats"`
	Tasks          []Task         `json:"tasks"`
	Messages       []RoomMessage  `json:"messages"`
	Asks           []Ask          `json:"asks"`
	Finished       *FinishedState `json:"finished,omitempty"`
	RecordCount    int            `json:"recordCount"`
	DuplicateCount int            `json:"duplicateCount"`
}

var stateWeight = map[string]int{
	"dropped": 0,
	"open":    1,
	"need":    2,
	"doing":   3,
	"done":    4,
}

const maxHistory = 64

func isValidState(s string) bool {
	_, ok := stateWeight[s]
	return ok
}

func stateRank(s string) int {
	if w, ok := stateWeight[s]; ok {
		return w
	}
	return -1
}

// StableStringify encodes v deterministically with recursively sorted map keys.
func StableStringify(v any) string {
	b, _ := json.Marshal(v)
	var decoded any
	if err := json.Unmarshal(b, &decoded); err != nil {
		return string(b)
	}
	var write func(any, *strings.Builder)
	write = func(val any, sb *strings.Builder) {
		switch x := val.(type) {
		case map[string]any:
			keys := make([]string, 0, len(x))
			for k := range x {
				keys = append(keys, k)
			}
			sort.Strings(keys)
			sb.WriteByte('{')
			for i, k := range keys {
				if i > 0 {
					sb.WriteByte(',')
				}
				kb, _ := json.Marshal(k)
				sb.Write(kb)
				sb.WriteByte(':')
				write(x[k], sb)
			}
			sb.WriteByte('}')
		case []any:
			sb.WriteByte('[')
			for i, item := range x {
				if i > 0 {
					sb.WriteByte(',')
				}
				write(item, sb)
			}
			sb.WriteByte(']')
		default:
			eb, _ := json.Marshal(val)
			sb.Write(eb)
		}
	}
	var sb strings.Builder
	write(decoded, &sb)
	return sb.String()
}

// CanonicalizeRecords deduplicates by id (deterministic lexicographically smallest canonical JSON)
// and sorts records in total order (clock, id).
func CanonicalizeRecords(input []HiveRecord) ([]HiveRecord, int) {
	type held struct {
		rec HiveRecord
		key string
	}
	byID := make(map[string]held, len(input))
	dups := 0
	for _, r := range input {
		k := StableStringify(r)
		if existing, ok := byID[r.ID]; ok {
			dups++
			if k < existing.key {
				byID[r.ID] = held{rec: r, key: k}
			}
			continue
		}
		byID[r.ID] = held{rec: r, key: k}
	}
	out := make([]HiveRecord, 0, len(byID))
	for _, h := range byID {
		out = append(out, h.rec)
	}
	sort.Slice(out, func(i, j int) bool {
		return compareRecordOrder(out[i], out[j]) < 0
	})
	return out, dups
}

func cloneReport(r *TaskReport) *TaskReport {
	if r == nil {
		return nil
	}
	cp := &TaskReport{}
	if r.Summary != nil {
		s := *r.Summary
		cp.Summary = &s
	}
	if r.Changed != nil {
		cp.Changed = append([]string(nil), r.Changed...)
	}
	if r.Checks != nil {
		cp.Checks = append([]TaskCheck(nil), r.Checks...)
	}
	if r.Remaining != nil {
		cp.Remaining = append([]string(nil), r.Remaining...)
	}
	return cp
}

func applyOptionalString(raw json.RawMessage, target *string) {
	if len(raw) == 0 {
		return
	}
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "null" || trimmed == `""` {
		*target = ""
		return
	}
	var s string
	if err := json.Unmarshal(raw, &s); err == nil {
		*target = s
	}
}

type pendingChange struct {
	rec  HiveRecord
	base string
}

type followResult struct {
	path      []pendingChange
	bestState int
	bestStep  int
	finishes  []pendingChange
}

type taskAcc struct {
	task           Task
	baseRecordID   string
	hasExplicitAdd bool
	changes        []pendingChange
}

func resolveTask(acc *taskAcc) {
	children := make(map[string][]pendingChange)
	byID := make(map[string]pendingChange)
	for _, ch := range acc.changes {
		byID[ch.rec.ID] = ch
		children[ch.base] = append(children[ch.base], ch)
	}
	for b := range children {
		list := children[b]
		sort.Slice(list, func(i, j int) bool {
			return compareRecordOrder(list[i].rec, list[j].rec) < 0
		})
	}

	visiting := make(map[string]bool)
	var follow func(nodeID string, cur *pendingChange) followResult
	follow = func(nodeID string, cur *pendingChange) followResult {
		visiting[nodeID] = true
		type subPair struct {
			next pendingChange
			res  followResult
		}
		var subs []subPair
		for _, nxt := range children[nodeID] {
			if visiting[nxt.rec.ID] {
				continue
			}
			n := nxt
			subs = append(subs, subPair{next: n, res: follow(n.rec.ID, &n)})
		}
		delete(visiting, nodeID)

		sort.Slice(subs, func(i, j int) bool {
			if subs[i].res.bestState != subs[j].res.bestState {
				return subs[i].res.bestState > subs[j].res.bestState
			}
			if subs[i].res.bestStep != subs[j].res.bestStep {
				return subs[i].res.bestStep > subs[j].res.bestStep
			}
			if len(subs[i].res.path) != len(subs[j].res.path) {
				return len(subs[i].res.path) > len(subs[j].res.path)
			}
			return compareRecordOrder(subs[i].next.rec, subs[j].next.rec) < 0
		})

		var finishes []pendingChange
		for _, s := range subs {
			finishes = append(finishes, s.res.finishes...)
		}
		selfState := -1
		selfStep := 0
		var path []pendingChange
		if cur != nil && cur.rec.Change != nil {
			selfState = stateRank(cur.rec.Change.State)
			if cur.rec.Change.StepIndex != nil {
				selfStep = *cur.rec.Change.StepIndex
			}
			if cur.rec.Change.State == "done" {
				finishes = append(finishes, *cur)
			}
			path = append(path, *cur)
		}
		bestState := selfState
		bestStep := selfStep
		if len(subs) > 0 {
			path = append(path, subs[0].res.path...)
			if subs[0].res.bestState > bestState {
				bestState = subs[0].res.bestState
			}
			if subs[0].res.bestStep > bestStep {
				bestStep = subs[0].res.bestStep
			}
		}
		return followResult{path: path, bestState: bestState, bestStep: bestStep, finishes: finishes}
	}

	var rootChange *pendingChange
	if !acc.hasExplicitAdd {
		if rc, ok := byID[acc.baseRecordID]; ok {
			cp := rc
			rootChange = &cp
		}
	}
	res := follow(acc.baseRecordID, rootChange)
	winners := make(map[string]bool, len(res.path))
	for _, p := range res.path {
		winners[p.rec.ID] = true
	}

	start := 0
	if len(acc.changes) > maxHistory {
		start = len(acc.changes) - maxHistory
	}
	acc.task.History = make([]TaskChangeRecord, 0, len(acc.changes)-start)
	for _, c := range acc.changes[start:] {
		var ch TaskChange
		if c.rec.Change != nil {
			ch = *c.rec.Change
			ch.Report = cloneReport(ch.Report)
		}
		acc.task.History = append(acc.task.History, TaskChangeRecord{
			RecordID: c.rec.ID,
			By:       c.rec.By,
			At:       c.rec.At,
			Change:   ch,
			Applied:  winners[c.rec.ID],
		})
	}

	for _, step := range res.path {
		c := step.rec.Change
		if c == nil {
			continue
		}
		var seatStr string
		if len(c.Seat) > 0 {
			trimmed := strings.TrimSpace(string(c.Seat))
			if trimmed != "null" && trimmed != `""` {
				_ = json.Unmarshal(c.Seat, &seatStr)
			}
		}
		if c.State == "doing" && seatStr != "" {
			acc.task.Since = step.rec.Time
		}
		if isValidState(c.State) {
			acc.task.State = c.State
		}
		applyOptionalString(c.Seat, &acc.task.Seat)
		if c.StepIndex != nil {
			acc.task.StepIndex = *c.StepIndex
		}
		if c.Steps != nil {
			acc.task.Steps = append([]string(nil), c.Steps...)
		}
		if c.Made != nil {
			acc.task.Made = append([]string(nil), c.Made...)
		}
		if c.MadeFiles != nil {
			acc.task.MadeFiles = append([]MadeFile(nil), c.MadeFiles...)
		}
		if c.Report != nil {
			acc.task.Report = cloneReport(c.Report)
		}
		if c.Note != nil {
			acc.task.Note = *c.Note
		}
		if c.Question != nil {
			acc.task.Question = *c.Question
		}
		if c.Options != nil {
			acc.task.Options = append([]string(nil), c.Options...)
		}
		if c.Answer != nil {
			acc.task.Answer = *c.Answer
		}
		if c.Why != nil {
			acc.task.Why = *c.Why
		}
		acc.task.CurrentRecordID = step.rec.ID
		acc.task.UpdatedAt = step.rec.At
	}

	var others []pendingChange
	for _, f := range res.finishes {
		if !winners[f.rec.ID] {
			others = append(others, f)
		}
	}
	sort.Slice(others, func(i, j int) bool {
		return compareRecordOrder(others[i].rec, others[j].rec) < 0
	})
	acc.task.Others = make([]TaskOtherFinish, 0, len(others))
	for _, f := range others {
		o := TaskOtherFinish{
			RecordID: f.rec.ID,
			By:       f.rec.By,
			At:       f.rec.At,
		}
		if f.rec.Change != nil {
			if f.rec.Change.Made != nil {
				o.Made = append([]string(nil), f.rec.Change.Made...)
			}
			if f.rec.Change.Report != nil {
				o.Report = cloneReport(f.rec.Change.Report)
				if f.rec.Change.Report.Summary != nil {
					o.Summary = *f.rec.Change.Report.Summary
				}
			}
		}
		acc.task.Others = append(acc.task.Others, o)
	}
}

// ReduceRoom deterministically folds append-only Hive records into a RoomState.
func ReduceRoom(input []HiveRecord) RoomState {
	records, dups := CanonicalizeRecords(input)

	removed := make(map[string]bool)
	for _, r := range records {
		if r.Type == "seatRemove" && r.SeatID != "" {
			removed[r.SeatID] = true
		}
	}

	seats := make(map[string]Seat)
	tasks := make(map[string]*taskAcc)
	asks := make(map[string]*Ask)
	messages := make([]RoomMessage, 0)
	pendingAnswers := make([]HiveRecord, 0)

	hasOpen := false
	title := ""
	cwd := ""
	each := false
	paused := false
	pausedReason := ""
	deleted := false
	var finished *FinishedState

	for _, r := range records {
		switch r.Type {
		case "open":
			if !hasOpen {
				hasOpen = true
				title = r.Title
				if r.Cwd != nil {
					cwd = *r.Cwd
				}
				if r.Each != nil {
					each = *r.Each
				}
			} else {
				if r.Cwd != nil {
					cwd = *r.Cwd
				}
				if r.Each != nil {
					each = *r.Each
				}
			}
		case "seat":
			if r.Seat != nil && r.Seat.ID != "" && !removed[r.Seat.ID] {
				if _, exists := seats[r.Seat.ID]; !exists {
					seats[r.Seat.ID] = Seat(*r.Seat)
				}
			}
		case "seatMode":
			if s, ok := seats[r.SeatID]; ok && r.Mode != "" {
				s.Mode = r.Mode
				seats[r.SeatID] = s
			}
		case "seatRebind":
			if s, ok := seats[r.SeatID]; ok && r.Patch != nil {
				p := r.Patch
				if p.Agent != nil && *p.Agent != "" {
					s.Agent = *p.Agent
				}
				if p.Node != nil && *p.Node != "" {
					s.Node = *p.Node
				}
				if p.Label != nil && *p.Label != "" {
					s.Label = *p.Label
				}
				if p.Name != nil {
					s.Name = *p.Name
				}
				applyOptionalString(p.Cwd, &s.Cwd)
				applyOptionalString(p.Mode, &s.Mode)
				applyOptionalString(p.Model, &s.Model)
				applyOptionalString(p.Effort, &s.Effort)
				applyOptionalString(p.ProfileID, &s.ProfileID)
				applyOptionalString(p.HostID, &s.HostID)
				applyOptionalString(p.ThreadID, &s.ThreadID)
				seats[r.SeatID] = s
			}
		case "seatRemove":
			delete(seats, r.SeatID)
		case "say":
			messages = append(messages, RoomMessage{
				RecordID: r.ID,
				By:       r.By,
				At:       r.At,
				Time:     r.Time,
				Text:     r.Text,
				To:       r.To,
				About:    r.About,
				Start:    r.Start,
				Files:    r.Files,
				Kind:     "say",
			})
		case "trouble":
			messages = append(messages, RoomMessage{
				RecordID: r.ID,
				By:       r.By,
				At:       r.At,
				Time:     r.Time,
				Text:     r.Text,
				SeatID:   r.SeatID,
				Kind:     "trouble",
			})
		case "afresh":
			note := r.Note
			if note == "" {
				note = "Session restarted afresh"
			}
			messages = append(messages, RoomMessage{
				RecordID: r.ID,
				By:       r.By,
				At:       r.At,
				Time:     r.Time,
				Text:     note,
				SeatID:   r.SeatID,
				Kind:     "afresh",
			})
		case "add":
			if r.Task != nil {
				if _, exists := tasks[r.Task.ID]; !exists {
					steps := r.Task.Steps
					if steps == nil {
						steps = []string{}
					}
					needs := r.Task.Needs
					if needs == nil {
						needs = []string{}
					}
					tasks[r.Task.ID] = &taskAcc{
						task: Task{
							ID:              r.Task.ID,
							Title:           r.Task.Title,
							Details:         r.Task.Details,
							Steps:           append([]string(nil), steps...),
							Needs:           append([]string(nil), needs...),
							For:             r.Task.For,
							By:              r.By,
							State:           "open",
							Made:            []string{},
							CurrentRecordID: r.ID,
							UpdatedAt:       r.At,
							History:         []TaskChangeRecord{},
							Others:          []TaskOtherFinish{},
						},
						baseRecordID:   r.ID,
						hasExplicitAdd: true,
					}
				}
			}
		case "task":
			acc, ok := tasks[r.TaskID]
			if !ok {
				acc = &taskAcc{
					task: Task{
						ID:              r.TaskID,
						Title:           r.TaskID,
						Steps:           []string{},
						Needs:           []string{},
						State:           "open",
						Made:            []string{},
						CurrentRecordID: r.ID,
						UpdatedAt:       r.At,
						History:         []TaskChangeRecord{},
						Others:          []TaskOtherFinish{},
					},
					baseRecordID:   r.ID,
					hasExplicitAdd: false,
				}
				tasks[r.TaskID] = acc
			}
			base := r.On
			if base == "" {
				base = acc.baseRecordID
			}
			acc.changes = append(acc.changes, pendingChange{rec: r, base: base})
		case "ask":
			if r.Ask != nil {
				if _, exists := asks[r.Ask.ID]; !exists {
					opts := r.Ask.Options
					if opts == nil {
						opts = []AskOption{}
					}
					asks[r.Ask.ID] = &Ask{
						ID:             r.Ask.ID,
						Kind:           r.Ask.Kind,
						Title:          r.Ask.Title,
						Text:           r.Ask.Text,
						Options:        append([]AskOption(nil), opts...),
						Free:           r.Ask.Free,
						TaskID:         r.Ask.TaskID,
						By:             r.By,
						IgnoredAnswers: []IgnoredAnswer{},
					}
				}
			}
		case "answer":
			pendingAnswers = append(pendingAnswers, r)
		case "paused":
			paused = r.Paused
			if r.Paused {
				pausedReason = r.Reason
			} else {
				pausedReason = ""
			}
		case "deleted":
			deleted = true
		case "finished":
			if finished == nil || compareLamport(r.At, finished.At) > 0 {
				sum := ""
				if r.Summary != nil {
					sum = *r.Summary
				}
				finished = &FinishedState{By: r.By, At: r.At, Summary: sum, Count: r.Count}
			}
		}
	}

	for _, ans := range pendingAnswers {
		ask, ok := asks[ans.AskID]
		if !ok {
			continue
		}
		wins := ask.AnsweredBy == ""
		if !wins && ask.AnsweredAt != nil {
			prev := HiveRecord{At: *ask.AnsweredAt, ID: ask.AnsweredRecordID}
			wins = compareRecordOrder(ans, prev) < 0
		}
		if wins {
			if ask.AnsweredBy != "" && ask.AnsweredAt != nil {
				ask.IgnoredAnswers = append(ask.IgnoredAnswers, IgnoredAnswer{
					RecordID: ask.AnsweredRecordID,
					By:       ask.AnsweredBy,
					At:       *ask.AnsweredAt,
				})
			}
			atCopy := ans.At
			ask.AnsweredBy = ans.By
			ask.AnsweredAt = &atCopy
			ask.AnsweredRecordID = ans.ID
			ask.OptionID = ans.OptionID
			ask.AnswerText = ans.Text
		} else {
			ask.IgnoredAnswers = append(ask.IgnoredAnswers, IgnoredAnswer{
				RecordID: ans.ID,
				By:       ans.By,
				At:       ans.At,
			})
		}
	}

	for _, acc := range tasks {
		resolveTask(acc)
	}

	seatList := make([]Seat, 0, len(seats))
	for _, s := range seats {
		seatList = append(seatList, s)
	}
	sort.Slice(seatList, func(i, j int) bool { return seatList[i].ID < seatList[j].ID })

	taskList := make([]Task, 0, len(tasks))
	for _, acc := range tasks {
		taskList = append(taskList, acc.task)
	}
	sort.Slice(taskList, func(i, j int) bool { return taskList[i].ID < taskList[j].ID })

	askList := make([]Ask, 0, len(asks))
	for _, a := range asks {
		askList = append(askList, *a)
	}
	sort.Slice(askList, func(i, j int) bool { return askList[i].ID < askList[j].ID })

	return RoomState{
		Title:          title,
		Cwd:            cwd,
		Each:           each,
		Paused:         paused,
		PausedReason:   pausedReason,
		Deleted:        deleted,
		Seats:          seatList,
		Tasks:          taskList,
		Messages:       messages,
		Asks:           askList,
		Finished:       finished,
		RecordCount:    len(records),
		DuplicateCount: dups,
	}
}

// ReadyTasks returns open tasks whose dependencies are all done.
func ReadyTasks(state RoomState) []Task {
	byID := make(map[string]Task, len(state.Tasks))
	for _, t := range state.Tasks {
		byID[t.ID] = t
	}
	out := make([]Task, 0)
	for _, t := range state.Tasks {
		if t.State != "open" {
			continue
		}
		ready := true
		for _, dep := range t.Needs {
			if dt, ok := byID[dep]; !ok || dt.State != "done" {
				ready = false
				break
			}
		}
		if ready {
			out = append(out, t)
		}
	}
	return out
}
