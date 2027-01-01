# Release notes

## Next version

- **A new design** for every screen, and a short tour in **Settings › General**.
- **Calls:** Parello offers to record both sides. Recordings can be paused.
- **Readable names** for recordings: “Recording 27 Dec 2026, 13:31”.
- **AI models** download in the app, with advice on which fits your Mac.
- **Dictation history** shows what cleanup changed. Deletes can be undone.
- **One audio file per recording.** Extra copies, and the audio of recordings you removed, are deleted when this version first starts.

Your recordings, transcripts, dictations and settings stay as they are.

**New**

- **A new design** for every screen, in light and dark, with a new app icon. A short onboarding helps you set up a new installation. It says what each model is for, and nothing downloads until you press its button. The Flow Bar and your dictation shortcut start when the speech model is ready. Afterwards, a tour shows you around. Start it again in **Settings › General**.
- **Pause a recording.** Nothing is saved while it is paused, and the recording continues without a gap. The Flow Bar and the menu bar say "Paused".
- **Undo a delete.** Dictations, vocabulary and inserts can be brought back for 5 seconds. If you quit Parello in that time, they are deleted.
- **Tasks in the Meeting protocol.** Its action items can be ticked off, and show an owner and a date when somebody said them. Check them before you rely on them: the model sometimes lists a suggestion nobody agreed to. Other templates show plain lines.
- **Dictation history.** Open a dictation to see what cleanup changed, and switch between the original and the cleaned text.
- **Mac menus.** Copy, paste, undo, select all and Quit now work from the keyboard and the menu bar.
- **Download the AI model in the app.** Settings › Models and the Brief tab offer a Download button with the size and progress, instead of a Terminal command. Closing “Add model…” no longer stops a download. Cancelling removes what was downloaded, so the next download starts fresh. Do not quit Parello while a model downloads; closing the window is fine.
- **Clearer when the AI model is missing.** Polish transcript is greyed out and says why. Dictation cleanup and **Apply to every dictation** say that they need the model, and that your words are inserted as recognized until then.
- **A download shows on every page.** While a model downloads, the sidebar says so on every page, with the progress and “Don’t quit Parello”. Click the line to open **Settings › Models**, where you can cancel. **Transcribe** and **Dictation** show the progress of the speech model too, and say that you can start as soon as it is ready. Home now also shows AI model downloads that you started in Settings or on the Brief tab, and Parello tells you when the model is ready.
- **A lighter AI model for small Macs.** Qwen 3.5 2B (3.2 GB) is in the model list. Parello suggests it on Macs with less than 16 GB of memory.

**What is different**

- **Removing a recording now deletes all of its audio.** Before, **Also delete its audio and results from disk** left hidden copies in Parello's data folder. This version deletes those leftovers when it first starts. A finished recording now keeps one audio file instead of three or more, so it takes a third of the space or less.
- **Recordings have readable names.** A new recording is called “Recording 27 Dec 2026, 13:31”, after the time it started, until you rename it. Its folder and files in Finder have the same name, with a dot in the time. Older recordings get such a name in Parello; their files stay as they are. The line with the version and the models is now under **Details**, at the end of the page.
- **Folders in Finder** are called like the recording: “Weekly Team Sync” instead of “weekly_team_sync”. They show only the files you can read; the files that only programs use (.json and .rttm) are hidden, also in older folders. Press Command-Shift-Period in Finder to see them. Older folders keep their name until you rename the recording.
- Lists and briefs show when a recording started, not when it ended. The brief of an imported file no longer shows the day of the import as the day of the meeting.
- Transcribe has one list with all recordings, and one language for recording and importing.
- Speaker labels are not ticked in advance any more. They have their own **Download** button, also in **Settings › Models**, and **Not now** on Home takes the offer away.
- Cancelling the download of the speech model deletes the unfinished part, as for the AI model. The next download starts fresh.
- Downloads stop less often, and say why. On a slow internet connection, the speech model and the speaker labels no longer give up after a fixed time, and the AI model also finishes while you record. If a download does stop, Parello says what to do instead of showing an error code.
- While you record, the live text uses the full width of Transcribe. Import comes back when the recording stops.
- When you record both sides of a call, the live text now has the words of both in full. Before, it often lost many of them. The finished transcript was always complete.
- Live text is much closer to the finished transcript: in our test meetings, 7 of 100 words differed instead of 22. What you have read rarely changes again, and your Mac has a third of the work. After you stop, the text keeps its lines and times until the transcript is ready.
- Live text keeps the space before an amount, as in “is $12”, and no longer breaks a number like 3.5 into two lines.
- Parello needs much less memory while it records, transcribes and dictates: under 3 GB instead of more than 8 GB on our test Mac. That leaves more for your other apps.
- **Templates** shows all eight parts a Meeting protocol can have, not only the first three. A copy of it starts with all of them.
- Vocabulary and Inserts show the search and the sorting once there is something to search.
- The Dictation page is simpler: your shortcut in one line, then your dictations. Length, language and cleanup are in the details of each dictation.
- Dictation cleanup is off in a new installation. Turn it on in **Rewrites**. If you already use Parello, your setting stays as it is.
- The bar about other dictation apps no longer covers the top of the window. The advice is now where you choose the shortcut: turn off the shortcut of the other app, or both will type.
- The Flow Bar has a new, smaller design that matches the app, in light and dark, with shorter messages.
- Dictating for more than two minutes no longer loses your words. At two minutes Parello stops, writes what you said and says so.
- Dictation no longer types an invented “Yeah.” or “Okay.” when you press the shortcut and say nothing.
- When the other app does not confirm that your words arrived, Parello says “Pasted (not confirmed)” instead of “Paste sent” or “Sent, unverified”.
- A polished transcript opens polished. **Original** is one click away, and **Undo** removes the polished version.
- Choosing another template or language for a finished brief rewrites it at once.
- Every brief ends with a note that it is AI-generated and can contain mistakes. It replaces the list of lines that may have lost a "not", which was often wrong.
- Built-in templates and rewrites cannot be edited. Duplicate one to make your own. Templates you had already changed are kept under **Your templates**.
- Vocabulary is sorted by name; stars are no longer shown.
- Parello asks before a new setting deletes recording audio sooner.
- **Open in Finder** selects the transcript's folder instead of opening it.
- The local AI model Qwen 3.5 4B is listed as about 4 GB, the size of its largest download. The model is the same.
- The first time Parello opens, its window fills the screen. On a very large monitor it opens at 1440 × 900 instead. After that it reopens with the size and position you left it in.
- “Add model…” now says what this Mac has: its memory and its free disk space. **Settings › Models** names the free disk space too.
- **Settings › Models** now says why a local AI model is recommended for this Mac. If you choose a model that is heavy for this Mac's memory, Parello says so before the download. If it is too large for this Mac, **Download** is greyed out.
- The brief of a longer meeting is ready in about half the time. Parello used to write most briefs three times to look for a lost “not”, which only helps with recordings of a few minutes. Longer ones are now written once.
- A brief that gets stuck now stops by itself. A local AI model sometimes repeats a word or whole topics without end, or falls silent, and Parello used to wait up to 15 minutes. Now it notices this and tries again by itself, up to three attempts in all. Only if none of them finishes does it say so and offer **Try again**.
- Briefs written by the smaller AI models no longer show leftover words such as “outcome” or the same line twice.
- **Copy brief** says “Nothing noted.” where the meeting said nothing, instead of empty tables and lone dashes.
- Briefs work on a Mac with a web proxy in its network settings, as some companies use. Earlier versions sent the text of the meeting to that proxy, and the brief failed. Now it goes straight to the local AI on your Mac.
- **Vocabulary** now says what it does: it fixes words that dictation gets wrong. A new term needs both what Parello writes and what to change it to. Terms you added alone are kept and marked “No effect yet”.
- **Record from** on Transcribe keeps your choice. Parello remembers whether you record the microphone, system audio or both, also after you quit it, and the Flow Bar's record button uses the same choice.
- Parello no longer says “Load failed” now and then when nothing is wrong.
- Messages use plain words, the same names everywhere, and say what to do next. When the speech model is missing, every page says so in the same way, with a button that takes you to the download.
- Names stay with the right person when you press **Transcribe again**, also after you corrected a line or merged two speakers. Before, names could be swapped, and a cough at the start could make a transcript begin with “Speaker 2”.
- A recording goes on when you put headphones on, when they run empty or when you unplug a monitor. Before, that could end your microphone or the other side for the rest of the meeting. If a source cannot be started again, the page keeps saying so.
- A recording no longer stops by itself while people speak quietly, for example far from the Mac in a meeting room. Before Parello says “No speech for 2 minutes”, it now also looks at the live text.
- A recording in which nobody speaks now says so. Before, its transcript could show a few invented words.
- If your Mac’s disk fills up during a recording, Parello says so and keeps everything recorded until then. Recover it when there is space again. Before, the recording could disappear from the page without a word.
- Parello notices when you are on a call. **Transcribe** then offers **Record both**, and **Record** on the Flow Bar's “Record this meeting?” records both sides too. It only asks; nothing is recorded without your click.
- If macOS has not allowed Parello to record system audio, a recording of both sides goes on with your microphone and says so. Before, it did not start at all.

## Parello 0.1.2

- **Dictation finds the text field in more apps.** In apps built on Electron, such as VS Code, Parello could say "couldn't find the text field" even with the cursor in a text box. It now asks these apps to show their text fields when they come to the front.
- **Updating:** open **Settings › Version** and press **Check for updates**.

## Parello 0.1.1

A maintenance release. The app works the same as 0.1.0.

- **Corrected third-party notices.** They now say that the Mac app downloads Parello's pyannote Community-1 speaker pack (the unmodified upstream files, CC-BY-4.0, with attribution), and they list Gemma 4 E4B (Apache-2.0).
- **Updating from 0.1.0:** open **Settings › Version** and press **Check for updates**.

## Parello 0.1.0

The first downloadable version, for Apple Silicon Macs on macOS 14 or newer.

**First-run setup.** Setup opens the app as soon as you press **Download models**. The downloads continue in the background, with progress on Home. A macOS notification says when offline speech or Local AI is ready. macOS asks once for permission to show notifications.

**What you can do**

- **Transcribe.** Record a meeting live from your microphone and system audio, or import an audio file. Results are saved in a named folder under `~/Documents/Parello`.
- **Read and fix.** Transcript and Brief share one reader with playback, search, speaker colours, speaker renaming and correction, and **Open in Finder**.
- **Dictate into any app** with one key you choose. History keeps what you dictated.
- **Polish and brief (optional).** A local AI model through Ollama can tidy a transcript in the background and write a brief from an editable template. The original transcript is never changed.
- **Tools.** Vocabulary, Inserts and Rewrites for dictation, and Templates for briefs.

**First run**

- One setup screen downloads the Parakeet TDT v3 speech model (2.5 GB) once and, if you want them, speaker labels (33 MB). No account is needed, and you can open Home while the download runs.
- The same screen has an optional **Local AI** row, unticked by default. Tick **Include** to download the model with the others, or use **Download Local AI** after speech is ready. You can open Parello while it downloads.
- Parello asks for microphone, Accessibility and Input Monitoring access only when you start recording or set up dictation. Importing a file needs none of them.

**Private by design**

- Speech recognition and speaker labels run on your Mac. Parello never falls back to a cloud service, and it downloads models only when you ask.
- Briefs are written only by your local AI model. There is no cloud option. See [privacy and data paths](privacy-and-data-paths.md).

**What the download contains**

- The app carries its own Python 3.12, FFmpeg and Ollama, so nothing else has to be installed. It is about 1.6 GB.
- Polishing and briefs need a local AI model. Setup offers the one recommended for your Mac (Gemma 4 E4B, 9.5 GB, from 24 GB of memory; Qwen 3.5 4B, 3.4 GB, below that); **Settings › Models** shows what is ready.

**Known limits**

- Speaker labels are estimates. Live text can lag behind the recording while the Mac is busy; the saved audio is complete.
- Briefs can still get a detail wrong, more often with the smaller Qwen 3.5 4B model: in tests it joined "not on Monday" and "the fourteenth" into "Monday the fourteenth". Parello flags lines that seem to have lost a "not" in the Brief tab; check those against the transcript. Gemma 4 E4B got all test briefs right.
- English and German are the tested languages. Evidence for long meetings and for recovery after a quit or sleep mid-meeting is still being collected.
- **Check for updates** in **Settings › Version** downloads and installs a newer version. Parello only contacts the update server when you press it, unless you switch on the daily check there.
