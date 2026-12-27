package main

import "encoding/json"

// The API's shapes, as far as this app reads them (web/src/api/types.ts has them in full).

type counts struct {
	Due           int `json:"due"`
	Practice      int `json:"practice"`
	Prove         int `json:"prove"`
	Extra         int `json:"extra"`
	CardsDue      int `json:"cards_due"`
	CardsNew      int `json:"cards_new"`
	AnsweredToday int `json:"answered_today"`
}

func (c counts) waiting() int { return c.Due + c.CardsDue + c.Practice + c.Prove }

type todayBook struct {
	ID    int    `json:"book_id"`
	Title string `json:"title"`
	Read  *struct {
		UnitID        int     `json:"unit_id"`
		UnitTitle     string  `json:"unit_title"`
		ChapterTitle  string  `json:"chapter_title"`
		ChapterNumber *int    `json:"chapter_number"`
		Minutes       float64 `json:"est_minutes"`
	} `json:"read"`
	Practice counts `json:"practice"`
	Sections struct {
		Total int `json:"total"`
		Read  int `json:"read"`
	} `json:"sections"`
	Chapters struct {
		Total int `json:"total"`
		Read  int `json:"read"`
	} `json:"chapters"`
}

type today struct {
	Books    []todayBook `json:"books"`
	Practice counts      `json:"practice"`
}

type book struct {
	ID       int    `json:"id"`
	Title    string `json:"title"`
	Chapters []struct {
		ID      int    `json:"id"`
		Number  *int   `json:"number"`
		Title   string `json:"title"`
		Matter  bool   `json:"matter"`
		Reading *struct {
			Units int               `json:"n_units"`
			Read  int               `json:"n_read"`
			Done  bool              `json:"read"`
			After []json.RawMessage `json:"after"`
		} `json:"reading"`
	} `json:"chapters"`
}

type contents struct {
	ID     int               `json:"chapter_id"`
	BookID int               `json:"book_id"`
	Title  string            `json:"title"`
	JobID  *int              `json:"job_id"`
	After  []json.RawMessage `json:"after"`
	Units  []struct {
		ID      int     `json:"id"`
		Title   string  `json:"title"`
		ReadAt  *string `json:"read_at"`
		Stops   int     `json:"n_stops"`
		Minutes float64 `json:"est_minutes"`
	} `json:"units"`
}

type figure struct {
	X      figAxis `json:"x"`
	Y      figAxis `json:"y"`
	Curves []struct {
		ID     string       `json:"id"`
		Label  string       `json:"label"`
		Points [][2]float64 `json:"points"`
		Style  string       `json:"style"`
	} `json:"curves"`
	Points []struct {
		ID    string  `json:"id"`
		Label string  `json:"label"`
		X     float64 `json:"x"`
		Y     float64 `json:"y"`
	} `json:"points"`
	Regions []struct {
		ID      string       `json:"id"`
		Label   string       `json:"label"`
		Polygon [][2]float64 `json:"polygon"`
	} `json:"regions"`
}
type figAxis struct {
	Label string  `json:"label"`
	Min   float64 `json:"min"`
	Max   float64 `json:"max"`
}

type graphSpec struct {
	Mode       string   `json:"mode"`
	Directions []string `json:"directions"`
}
type graphAnswer struct {
	Marks     []string `json:"marks,omitempty"`
	Curve     string   `json:"curve,omitempty"`
	Direction string   `json:"direction,omitempty"`
	X         *float64 `json:"x,omitempty"`
	Y         *float64 `json:"y,omitempty"`
}
type graphReveal struct {
	Correct graphAnswer `json:"correct"`
	After   *figure     `json:"figure_after"`
}

type item struct {
	ID       int    `json:"item_id"`
	NodeID   *int   `json:"node_id"`
	Kind     string `json:"kind"` // numeric, choice, free, graph
	Title    string `json:"title"`
	Setup    string `json:"setup_md"`
	Question string `json:"question_md"`
	Answer   *struct {
		Kind string `json:"kind"`
		Unit string `json:"unit"`
		Hint string `json:"hint"`
	} `json:"answer"`
	Options     []string   `json:"options_md"`
	Figure      *figure    `json:"figure"`
	Graph       *graphSpec `json:"graph"`
	BookFigures []struct {
		UnitID int    `json:"unit_id"`
		Block  int    `json:"block"`
		Label  string `json:"label"`
	} `json:"book_figures"`
}

type rubricMark struct {
	Point string `json:"point_md"`
	Met   *bool  `json:"met"`
	Note  string `json:"note"`
}

// result of an item, from Practice or the Reader (which leaves out what only free text has).
type result struct {
	AttemptID   int          `json:"attempt_id"`
	Correct     *bool        `json:"correct"`
	Unknown     bool         `json:"unknown"`
	Value       *float64     `json:"value"`
	ChoiceIndex *int         `json:"choice_index"`
	Exact       *float64     `json:"exact"`
	RightIndex  *int         `json:"correct_index"`
	Solution    string       `json:"solution_md"`
	Note        string       `json:"note_md"`
	Graph       *graphReveal `json:"graph"`
	Learner     *learner     `json:"learner"`
	Score       *float64     `json:"score"`
	Points      []rubricMark `json:"points"`
	WrongClaims []string     `json:"wrong_claims"`
	Feedback    string       `json:"feedback_md"`
	Pending     bool         `json:"pending"`
}
type learner struct {
	Name     string `json:"node_name"`
	DueAt    string `json:"due_at"`
	Mastered bool   `json:"mastered"`
}

type unitBlock struct {
	I     int    `json:"i"`
	Type  string `json:"type"`
	MD    string `json:"md"`
	Page  *int   `json:"page"`
	Level *int   `json:"level"`
	Role  string `json:"role"`
	Label string `json:"label"`
	Image bool   `json:"image"`
}
type stop struct {
	ID       int     `json:"id"`
	Kind     string  `json:"kind"`
	After    int     `json:"after_block"`
	RevealTo *int    `json:"reveal_to"`
	Item     *item   `json:"item"`
	Result   *result `json:"result"`
	Rungs    []struct {
		Title string `json:"title"`
		Setup string `json:"setup_md"`
		Steps []struct {
			Name   string  `json:"name"`
			State  string  `json:"state"`
			Work   string  `json:"work_md"`
			Item   *item   `json:"item"`
			Result *result `json:"result"`
		} `json:"steps"`
	} `json:"rungs"`
}
type unit struct {
	ID           int         `json:"id"`
	ChapterID    int         `json:"chapter_id"`
	BookID       int         `json:"book_id"`
	Title        string      `json:"title"`
	ChapterTitle string      `json:"chapter_title"`
	PageStart    *int        `json:"page_start"`
	PageEnd      *int        `json:"page_end"`
	Paged        bool        `json:"paged"`
	Plain        bool        `json:"plain"`
	Writing      bool        `json:"writing"`
	Status       string      `json:"status"`
	Minutes      float64     `json:"est_minutes"`
	NStops       int         `json:"n_stops"`
	Blocks       []unitBlock `json:"blocks"`
	Stops        []stop      `json:"stops"`
	Ahead        []struct {
		After  int       `json:"after_block"`
		UnitID int       `json:"unit_id"`
		Block  unitBlock `json:"block"`
	} `json:"figures_ahead"`
	Refs []struct {
		Key    string    `json:"key"`
		UnitID int       `json:"unit_id"`
		Block  unitBlock `json:"block"`
	} `json:"figure_refs"`
	Next        *int `json:"next_unit_id"`
	NextChapter *struct {
		ID     int    `json:"chapter_id"`
		Title  string `json:"title"`
		UnitID *int   `json:"unit_id"`
	} `json:"next_chapter"`
}
type readerAnswer struct {
	Result result `json:"result"`
	Unit   *unit  `json:"unit"`
}

type practiceNext struct {
	Next *struct {
		Kind    string `json:"kind"`
		Context string `json:"context"`
		Reason  string `json:"reason"`
		Repeat  bool   `json:"repeat"`
		Node    string `json:"node_name"`
		BookID  *int   `json:"book_id"`
		Item    *item  `json:"item"`
		Card    *card  `json:"card"`
	} `json:"next"`
	Counts counts `json:"counts"`
}

type cardShape struct {
	Ord    int          `json:"ord"`
	Shape  string       `json:"shape"`
	Left   float64      `json:"left"`
	Top    float64      `json:"top"`
	Width  float64      `json:"width"`
	Height float64      `json:"height"`
	Rx     *float64     `json:"rx"`
	Ry     *float64     `json:"ry"`
	Points [][2]float64 `json:"points"`
	Oi     bool         `json:"oi"`
	Text   string       `json:"text"`
}
type card struct {
	ID      int    `json:"id"`
	Type    string `json:"type"`
	Version string `json:"version"`
	Prompt  struct {
		Type     string      `json:"type"`
		Question string      `json:"question"`
		HTML     bool        `json:"html"`
		Choices  []string    `json:"choices"`
		Unit     string      `json:"unit"`
		Image    string      `json:"image"`
		Active   int         `json:"active"`
		Shapes   []cardShape `json:"shapes"`
	} `json:"prompt"`
	Deck struct {
		Name string `json:"name"`
	} `json:"deck"`
	SelfRated bool `json:"self_rated"`
}
type cardResult struct {
	ReviewID int    `json:"review_id"`
	Verdict  string `json:"verdict"`
	Rating   int    `json:"rating"`
	Pending  bool   `json:"pending"`
	Answer   struct {
		Answer      any         `json:"answer"`
		Explanation string      `json:"explanation"`
		Rubric      string      `json:"rubric"`
		Unit        string      `json:"unit"`
		Shapes      []cardShape `json:"shapes"`
	} `json:"answer"`
	Grade *struct {
		Points      []rubricMark `json:"points"`
		WrongClaims []string     `json:"wrong_claims"`
		Feedback    string       `json:"feedback_md"`
	} `json:"grade"`
	Previews map[string]string `json:"previews"`
	Schedule struct {
		In string `json:"in"`
	} `json:"schedule"`
}
