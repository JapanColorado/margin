// What the search box understands (cards/search.py, Study Reader's and Anki's syntax), shown under
// it on request. Each example can be tried with a tap.
const ROWS: [example: string, meaning: string][] = [
  ["dog cat", "cards with both words, anywhere in their text"],
  ['"a phrase"', "the words together, in this order"],
  ["dog or cat", "either word"],
  ["-cat", "without the word"],
  ["d*g", "* stands for any run of letters, _ for one"],
  ["deck:Physics", "in the deck Physics or a deck inside it"],
  ['"deck:Physics::Lesson 1"', "a name with spaces goes in quotes"],
  ["tag:exam", "with the tag exam, or a tag under it (exam::final)"],
  ["type:choice", "one type: self_check, both_ways, fill_in, image_labels, choice, truefalse, calculation, short_answer"],
  ["is:due", "due today; also is:new, is:learn, is:learned, is:suspended, is:reported"],
  ["flag:1", "with the red flag (1 red, 2 orange, 3 green, 4 blue, 5 pink, 6 turquoise, 7 purple; 0 none)"],
  ["added:7", "made in the last 7 days; edited:7 changed, introduced:7 first practised"],
  ["rated:1", "practised today; rated:7:1 missed in the last 7 days"],
  ["prop:ivl>30", "an interval over 30 days; also prop:due (days from today), reps, lapses, s (stability), d (difficulty), r (recall chance)"],
  ["book:Perloff", "about a book whose title matches"],
  ["re:colou?r", "a regular expression over the cards' text"],
  ["(deck:A or deck:B) -is:new", "parentheses group terms"],
];

export function SearchHelp({ onTry }: { onTry: (q: string) => void }) {
  return (
    <div className="qsearch-help" data-testid="search-help">
      <p className="muted small">Search as in Anki: terms are combined with AND unless joined by or, and a - in front leaves out what matches.</p>
      <table>
        <tbody>
          {ROWS.map(([ex, what]) => (
            <tr key={ex}>
              <td>
                <button type="button" className="qsearch-try" onClick={() => onTry(ex)}>
                  <code>{ex}</code>
                </button>
              </td>
              <td>{what}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
