# Keeping private details out of the repository

This repository is public. `scripts/check-private.mjs` looks through the commits of each push before Git sends them. If it finds a private detail, nothing is pushed.

It refuses:

- API keys, tokens and private keys;
- email addresses, home network addresses, Windows user folders, exact coordinates, names of camera files, and the size of a photo library;
- pictures outside the test and sample folders, pictures with a location or a real camera name, and every video or archive;
- `.env`, logs, databases, the spec, `manual-checks.md` and `private-words.txt`;
- your Windows user name, the name of your computer, the address in `IMMICH_URL`, and every word in `private-words.txt`.

## Set up

Do this once in each copy of the repository. Git does not turn on hooks by itself.

1. Run `git config core.hooksPath scripts/hooks`.
2. Create `private-words.txt` in the root of the repository, with one word or phrase per line. Git ignores this file.

`npm run check:private` checks the commits that are not on GitHub yet, without pushing.

## When it refuses a push

It names the commit, the file and the line, with most of the text hidden. Remove the detail from the commit that added it. A later commit that deletes the line leaves it in the history.

If the text is harmless, add `private-check: ok` to that line, for example in a comment.

## Limits

- It cannot recognize a name, a street or a face. Put names and addresses in `private-words.txt`, and look at pictures yourself.
- It does not run for files edited or uploaded on GitHub's web page, or for a push with `--no-verify`.
- It shows no error for the commit author's address, unless that address is in `private-words.txt`.
