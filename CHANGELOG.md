# What's new in Our Shelves

Each version lists what changed, and anything you need to do when you update. The version you're running is shown at the bottom of **Settings** in the app, and Settings tells you when a newer one is out.

How to update depends on how you set it up: see [Updating](README.md#updating) in the README.

## 1.7.1 (14 December 2026)

**Fixed**
- **Log a finished book:** instead of scrolling a long list, type a few letters of the title, author or ISBN to find the book. Before you type, it suggests what you're reading now and your most recently added books.
- **Log a finished book:** the star rating no longer runs off the side of narrow phone screens.

**To do when you update:** nothing.

## 1.7.0 (14 December 2026)

**New licence**
- Our Shelves is now licensed under the **GNU Affero General Public License v3.0** (AGPL-3.0) instead of MIT. Running your own copy for the two of you is exactly as before. If someone changes the code and lets other people use their version over the internet, they now have to share their changes under the same licence.
- Versions up to 1.6.2 were released under MIT, and copies of those versions keep it.
- The **Our Shelves** name and logo aren't covered by the licence. See [TRADEMARKS.md](TRADEMARKS.md) for what's fine and what needs a different name.
- Settings now links to the app's source code. If you've changed the code, set `SOURCE_URL` to where your version can be found and the link will point there.

**To do when you update:** nothing.

## 1.6.2 (13 December 2026)

**Fixed**
- Wishlist, gift ideas and book suggestions: the new shop links no longer squeeze the book title into a narrow column on a phone. The buttons now sit under the book.
- "Wanted by Both of you" now reads "wanted by both of you".

**To do when you update:** nothing.

## 1.6.1 (13 December 2026)

**Fixed**
- Our year in books: the "year in a word" card now reads naturally when your year mixes several moods and genres.
- Our year in books: reading goals of more than about 20 books now fit on one shelf.

**To do when you update:** nothing.

## 1.6.0 (13 December 2026)

**New**
- **Our year in books.** A full-screen story of your reading year to tap through together: books and pages each, top-rated books, the pages race, the moods and genres of your year, biggest and quickest reads, busiest month, books you both read (and where you disagreed), reader types, notes, shelves added and goals. The last card saves as a picture to share. Open it from the Journal tab, or from the invitation on Now reading in December and January.
- **When did you finish it?** Ticking **Read by** on a book now asks when you finished it: an exact date, just the year, or "I don't remember". The journal does the same. Books you'd read before you started using the app now count in the journal and your year in books.
- **Add dates in one go.** If read books have no finish date, the Journal tab says how many and lets you add them all at once, with a button to set them all to one year.
- **Where to buy.** Wishlist books, gift ideas, suggestions and shop scans link to the main bookseller where you live (Waterstones in the UK, Barnes & Noble in the US, and others), plus Bookshop.org and your local library. Change the country in Settings → Where to buy.

**To do when you update:** nothing. If you've already ticked books as read, open the Journal tab and tap **Add dates**.

## 1.5.0 (13 December 2026)

**New**
- **Where is it?** Each book can have a room and a shelf (1 = top). When you photograph a shelf, choose the room and check each shelf's number, as the photo may only show part of the bookcase. Searching for a book tells you where it is. Rename or merge rooms in Settings.
- **Whose copy?** Mark a book as yours, your partner's or ours, and note where it came from ("Gift from Mum, Christmas 2019").
- **Copies and editions.** Settings and the Shelves tab point out books that look like duplicates. Merge copies of the same edition into one (counted as 2 copies, with reading history and notes kept), link different editions and look each one up by its ISBN, or say they're not the same book.
- **Filters on Shelves**: by room, shelf, genre, mood, length and whose copy, combined with the existing views.
- **Backup and export.** Download your whole library as one backup file and restore it on any copy of Our Shelves, for safekeeping or to move to a new server. It includes both of your secret gift ideas; your partner's are sealed in the file so it won't spoil a surprise. Also download your books and reading journal as spreadsheets.
- **Keeping your page up to date.** If your bookmark hasn't moved for a couple of days, Now reading asks where you're up to, with one-tap pages and a guess based on how fast you've been reading. It also tells you when your partner has left notes further on. The page dialog has +5, +10, +20 and +50 buttons.
- Read next won't suggest a book you've already read in another edition.

**To do when you update:** nothing.

## 1.4.0 (13 December 2026)

**Better at finding covers**
- **More places to look.** As well as Open Library, Google Books and Blackwell's, covers now come from **Apple Books**, **Hardcover** (if you've added a Hardcover key) and **Wikipedia**. Mainstream books that were left without a cover should now get one.
- **Books it had given up on get another go.** Every book still without a cover is searched again over the next day or so, even if it had already been tried three times.
- **"Find a cover"** on a book's details page, and **Look again** in Settings, search every source straight away.
- Photographing your own copy is still there, as the last resort.
- Fix: a blurb being saved could occasionally undo a cover found at the same moment.

**To do when you update:** nothing.

## 1.3.0 (13 December 2026)

**New**
- **A proper taste quiz.** Instead of ticking genres, you choose between opening lines, answer a few this-or-that questions, and say "want to read" or "not for me" to some of your own unread books. At the end you find out what kind of reader you are, such as *The Midnight Sleuth* or *The Teapot Reader*.
- **Guess your partner's answers.** Once you've both taken the quiz, play a round guessing what the other picked, and see how well you know their taste.
- **Where your tastes meet.** Settings and the quiz results show what you both love and where you split.
- Books you said you want to read come up first in your picks, and ones that aren't for you are hidden from them for six months.
- The old tick-boxes are still there as **Fine-tune**, in Settings and on your results.

**To do when you update:** nothing. Your existing tastes keep working; Read next will invite you to try the new quiz.

## 1.2.0 (13 December 2026)

**New**
- **"A new version is available."** Settings now tells you when there's a newer version, with links to what's new and how to update. Your server checks for the latest version number on GitHub at most twice a day; nothing about you or your library is sent.

**To do when you update:** nothing.

## 1.1.0 (13 December 2026)

**New**
- **Book details.** Tap a book on the Shelves tab to see its cover, rating, pages, genres and moods, where each of you is with it, and its blurb. Editing is now behind an **Edit** button, so you can't change a book by accident.
- **Blurbs.** The first time you open a book, its blurb is found in Google Books, Open Library or Hardcover and saved with the book. This never uses AI, so it costs nothing.
- **Your own blurbs.** The edit form has a **Blurb** box, for fixing a wrong one or adding the one from the back cover.
- **Version and "What's new"** at the bottom of Settings.

**To do when you update:** nothing.

## 1.0.0 (13 December 2026)

The first public version, as a self-host kit.

- **Run it yourself:** a one-click Deploy to Cloudflare button (free), a Deploy to Render button, Docker for home servers and NAS boxes, or `npm run setup` from the command line.
- **Built-in sign-in:** a setup code on first run, then your own password each, an invite link and QR code for your partner, and "Sign-in and devices" in Settings to add devices, reset passwords and sign out other devices.
- **The shelf Kindle**, served from the same app, with a **Kindle kit** to download from the Kindle tab with your picture address already inside.
- **Getting the normal Kindle back:** switch off the Kindle in Settings, restart the Kindle twice in a row, or use the 90 seconds after a restart. KUAL also has a "Stop the shelf display" option.
- Everything from the original app: shelf-photo and barcode import, Goodreads import, Now reading, page-pinned notes, the reading journal with couple stats and goals, Read next with the taste quiz and moods, the wishlist and secret gift ideas, the Shopping tab, Hardcover ratings, and Claude, OpenAI or Gemini for AI lookups.
