// What the search box understands (cards/search.py, Study Reader's and Anki's syntax), shown under
// it on request. Each example can be tried with a tap.
const ROWS: [example: string, meaning: string][] = [
  ["dog cat", "both words, anywhere"],
  ['"a phrase"', "the exact phrase"],
  ["dog or cat", "either word"],
  ["-cat", "without the word"],
  ["d*g", "* any letters, _ one letter"],
  ["deck:Physics", "in Physics or a deck inside it"],
  ['"deck:Physics::Lesson 1"', "a name with spaces, in quotes"],
  ["tag:exam", "tagged exam, or a tag under it (exam::final)"],
  ["type:choice", "self_check, both_ways, fill_in, image_labels, choice, truefalse, calculation, short_answer"],
  ['"note:Word card"', "cards of a note type"],
  ["is:due", "due today; also is:new, is:learn, is:learned, is:suspended, is:reported"],
  ["flag:1", "red; 2 orange, 3 green, 4 blue, 5 pink, 6 turquoise, 7 purple, 0 none"],
  ["added:7", "made in the last 7 days; also edited:7, introduced:7"],
  ["rated:1", "practised today; rated:7:1 missed in the last 7 days"],
  ["prop:ivl>30", "interval over 30 days; also due, reps, lapses, s (stability), d (difficulty), r (recall chance)"],
  ["book:Perloff", "from a book whose title matches"],
  ["re:colou?r", "a regular expression"],
  ["(deck:A or deck:B) -is:new", "parentheses group"],
];

export function SearchHelp({ onTry }: { onTry: (q: string) => void }) {
  return (
    <div className="qsearch-help" data-testid="search-help">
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
