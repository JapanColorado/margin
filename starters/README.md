# Starter textbooks

Openly licensed textbooks with part of their Crucible build, so that a new library has
something to study before any model call is made.

| Slug | Book | Licence of the book and of its bundle |
|---|---|---|
| `prob` | *Introduction to Probability*, J. R. Baxter. Version of 26 October 2026. <https://www-users.cse.umn.edu/~baxter/> | CC BY-SA 4.0 |
| `micro` | *Principles of Microeconomics 3e*, David Shapiro, Daniel MacDonald, Steven A. Greenlaw. OpenStax, 2022. <https://openstax.org/details/books/principles-microeconomics-3e> | CC BY-NC-SA 4.0 |
| `stats` | *Introductory Statistics 2e*, Barbara Illowsky, Susan Dean. OpenStax, 2023. <https://openstax.org/details/books/introductory-statistics-2e> | CC BY-NC-SA 4.0 |
| `calc1` | *Calculus Volume 1*, Gilbert Strang, Edwin "Jed" Herman. OpenStax, 2016. <https://openstax.org/details/books/calculus-volume-1> | CC BY-NC-SA 4.0 |
| `physics1` | *University Physics Volume 1*, William Moebs, Samuel J. Ling, Jeff Sanny. OpenStax, 2016. <https://openstax.org/details/books/university-physics-volume-1> | CC BY-NC-SA 4.0 |

What is built for each (chapters mapped, concepts, chapters ready to study) is in
`catalog.json` under `built`, and printed by `crucible starter list`.

## What is in this directory

- `catalog.json`: one entry per starter: what the book is, its licence and credit line, where
  its publisher serves the file (`source.url`, with the file's SHA-256 and size), and what the
  bundle contains.
- `<slug>.json.gz`: the bundle. Gzipped JSON holding the pages that were transcribed (Markdown
  with LaTeX), the chunks citations point at, the knowledge graph (concepts, their quoted
  citations, prerequisite and contrast links), the verified items (scenarios with their
  simulations, practice variants, placement items), and sealed chapter tests. It does not hold
  the reading layout: the questions asked inside the reading are written on the importing
  machine by its first prepare run.

The books' own files are not here. `crucible starter import` fetches each from its publisher.

A bundle holds nothing about a learner. `crucible starter export` leaves out attempts, mastery,
study time, plans, the profile, and transfer missions (which are written from one person's
interests). Chapters that were built as the textbook-only arm of an experiment are exported as
not built.

## Licences

**The OpenStax books** are © Rice University and licensed under the
[Creative Commons Attribution-NonCommercial-ShareAlike 4.0 International License](https://creativecommons.org/licenses/by-nc-sa/4.0/).
Access them for free at [openstax.org](https://openstax.org). Their bundles here are
adaptations: pages were transcribed by a model into Markdown, split into chunks, and used to
write concepts, questions and simulations that cite the book. Changes were made,
and OpenStax and Rice University do not endorse them. As the licence requires, **each of these
four bundles is shared under CC BY-NC-SA 4.0 as well**: it may be copied and adapted for
non-commercial purposes, with this credit, under the same licence. This applies to the bundle
files only, not to the rest of the repository.

***Introduction to Probability*** is by J. R. Baxter and licensed under the
[Creative Commons Attribution-ShareAlike 4.0 International License](https://creativecommons.org/licenses/by-sa/4.0/)
(stated on page ii of the book's file). The latest version and its source files are at
<https://www-users.cse.umn.edu/~baxter/>. Its bundle is an adaptation made in the same way as
the OpenStax ones, changes were made, and the author does not endorse it. As the licence
requires, **`prob.json.gz` is shared under CC BY-SA 4.0**, which unlike the OpenStax licence
also allows commercial use. The file's name carries the date of the version, so `source.url`
stops working when the author publishes a new one: the bundle still imports, without page
images, until the starter is rebuilt from the new file.

Model-written material is checked by Crucible's verifier, not by the books' authors. Errors in
it are Crucible's.

## Adding or refreshing a starter

1. Build the book in a library of its own, so that nothing of your study history is near it:
   ```bash
   export CRUCIBLE_HOME=~/.local/share/crucible-starter-builds/<slug>
   pixi run crucible add book.pdf
   pixi run crucible build graph 1 1 2 3      # the chapters to map
   pixi run crucible build chapter 1 1        # the chapters to make ready for study
   ```
2. `pixi run crucible starter export 1 <slug>` writes `<slug>.json.gz` and the measured fields of
   the catalogue entry (checksum, size, pages, `built`).
3. Fill in the rest of the entry by hand: `subject`, `blurb`, `license`, `attribution`,
   `homepage`, `source.url`. Check the licence in the book's own file, not from memory, and
   make sure it allows adaptations.
4. Try it: `CRUCIBLE_HOME=$(mktemp -d) pixi run crucible starter import <slug>`.

A starter can be extended the same way: import it into a build library, build more, export
again under the same slug.
