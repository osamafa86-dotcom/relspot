# Narration in a reporter's voice, with a dictionary of names

Approved by the owner on 2027-01-01, in the conversation in which the voice of a first reporter was tried.

## Why

The editors want a finished video with a voice-over in the voice of their own reporters. Trials showed
that the speech service (ElevenLabs, `eleven_v4`) says ordinary words well and the names of small towns
badly. Vowel marks in the text did not help; the International Phonetic Alphabet between slashes did, and
nine names of the Jenin governorate were heard and approved that way. Writing the speech out again with a
speech-to-text service does not show a wrong pronunciation: only an ear does.

## What the editor meets

1. They send the material and the text, and write «بصوت مراسل جنين» with it. Without these words nothing
   is narrated.
2. The bot says the names of places from its dictionary. For a name that is not in it, it asks, and does not
   guess: the editor writes the name with its vowel marks, or has it read as it stands.
3. The bot sends the sound alone. The montage does not begin before somebody approved it.
4. A name that is said wrong is corrected by writing it with its vowel marks. That is kept for the whole team,
   and the sound is made again.
5. The video carries «صوت مولّد».

`/names` shows and changes the dictionary, for everyone. `/voices` is the admins': the voices, and whether
the reporter agreed to being published with theirs. Until they did, every sound and video says that it is an
internal trial.

## Not in this

- No new voice is made by the bot: a voice is saved in the team's account at the service, and the bot is told its id.
- A narration is asked for before the montage begins, not after its stories or its preview.
- No narration for a request without a picture or a clip.

## Approaches

- **The service's own pronunciation dictionary.** It takes rules for phoneme tags, which `eleven_v4` does not
  read, and it lives outside the bot, where the team cannot change it from Telegram. Not taken.
- **The model of the conversation writes the pronunciation.** It would guess, which is what the editors were
  angry about. Not taken.
- **The program turns a name with its vowel marks into the alphabet.** The same marks give the same sound every
  time, the nine approved names come out of it letter for letter, and the editor needs nothing but Arabic.
  Taken. The alphabet itself is taken as well, for a sound Arabic marks cannot write.

And for where it stands in the work:

- **A new state of a request.** Every list, card and wait would have to learn it. Not taken.
- **A gate before the montage begins.** The request goes on gathering while its sound is made and heard, and
  the approved sound joins the material like any file the editor sent. Fetching, copying to another page, opening
  again and changing the video need to know nothing of it. Taken.

## Parts

| Part | Does |
|---|---|
| `narration/pronounce.ts` | vowel marks → alphabet; finds names in a text with what is joined to them (و، ف، ب، ل، ك، ال); builds the text that is spoken |
| `narration/asked.ts` | finds «بصوت …» in a text, and takes it out |
| `narration/check.ts` | compares what was heard with the text: words left out in a row, and numbers |
| `narration/speech.ts` | the speech service: a text in, a sound and the time of each character out |
| `narration/desk.ts` | the course of one narration: names, sound, approval, buttons, restart |
| `narration/commands.ts` | `/names`, `/voices` |
| store, schema 8 | `voices`, `pronunciations` (with the nine names), `job_narrations` |
| `montage/` | the log knows the narration and its words; the program lays it whole, once and in order |
| core, renderer, templates | `generatedVoice` on a cut; the page shows the words, in the language of the video |

One small request to a model reads the editor's text: which part of it is to be read aloud, and which names of
small places are in it. The program holds the answer to the text word for word. Without the model the whole
text is read, and the card says to listen for the names.

## What can go wrong

- No key, or a key that may not speak: the editor is told, and may go on without a narration. The doctor says it too.
- The service leaves words out: found by writing the sound out, made once more, and said if it is still so.
- The bot stops while a sound is made: it is made again at the start.
- A voice is removed: nothing new is made with it.
