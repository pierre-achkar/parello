# Parello identity usage

The parrot is the Parello mark. The design system lives in the Parello Design
System artifact.

## Files

- `app-icon.svg`: sky-gradient squircle plate with the full-colour parrot,
  with soft shading. Dock, launcher and browser favicon, at every size.
- `parrot.svg`: full-colour parrot with soft shading, no plate. In-app brand mark on light or dark
  surfaces.
- `parrot-mono.svg`: single black ink with an even-odd eye cut-out. Print,
  stamps, one-colour and tiny uses.

## Rules

- Keep clear space of at least 1/4 of the parrot's width on every side.
- Below 24 px use `parrot-mono.svg` or the app icon, not the full-colour parrot.
- Do not recolour the parrot or add accessories (hats, headphones, text).

## Palette

| Role | Hex |
| --- | --- |
| parrot | `#22A87D` |
| parrot-light | `#8EE6A8` |
| accent | `#157A5C` |
| beak | `#FF8A1F` |
| sky | `#E6F2FF` |
| ink | `#1D1D1F` |

## App icon

`AppIcon.iconset/` holds the standard macOS PNG sizes, rendered from
`app-icon.svg`; `AppIcon.icns` is the bundled file. Rebuild it with:

```bash
iconutil -c icns desktop/ParelloApp/Resources/AppIcon.iconset \
  -o desktop/ParelloApp/Resources/AppIcon.icns
```

The native build copies `AppIcon.icns` into the bundle and validates it. The
frontend uses `parello-parrot.svg` (the parrot) in the sidebar and
`favicon.svg` (the app icon) for browser tabs.

## Identity boundary

Parello is the visible product name; see `docs/branding/approved-identity.md`
for the stable technical identifiers.
