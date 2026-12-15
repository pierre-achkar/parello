"""Small JSON-backed stores for user state: saved job defaults and the
vocabulary dictionary. Both read once, write through on change, and degrade
to empty rather than failing a request when the file is unreadable."""
