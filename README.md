# West Marches: Generative Atlas & Battlemaps (Foundry VTT v14+)

Module Foundry VTT v14 de génération procédurale continue d'atlas **West Marches** (hexcrawl + battlemaps tactiques liées en 1 clic).

## Installation (Manifest URL)

Dans Foundry VTT (`Add-on Modules` → `Install Module` → `Manifest URL`) :

```
https://github.com/Sovahless/west-marches-atlas/releases/latest/download/module.json
```

## Fonctionnalités principales

- **Génération procédurale continue à Seed (Simplex 2D + Ridge Noise + Heatmaps)** : 12 biomes logiques, hydrologie descendante (rivières), réseau routier A\* depuis le Bastion de départ `(0, 0)` et 4 presets géographiques.
- **Extension hybride `+6` rangées/colonnes** : agrandissez la carte dans n'importe quelle direction (Nord, Sud, Ouest, Est ou Tout autour) depuis la même Seed sans déplacer les lieux existants ni écraser vos modifications.
- **Brouillard d'exploration hex par hex anti-métagame** : les joueurs ne voient que les hexagones explorés (cuits dans le fond de scène), tandis que le MJ dispose d'une surcouche PIXI **Rayons X**. Révélation automatique configurable au déplacement des pions joueurs.
- **Points d'Intérêt & Journaux auto-générés** : chaque POI crée un `JournalEntry` à 2 pages (*Notes des Explorateurs* débloquée à la découverte + *Secrets du MJ*) et une épingle sur la carte.
- **Éditeur au pinceau MJ (6 modes)** : Inspecteur, Pinceau de biomes, Traceur de rivières/routes, Placement de POIs, Pinceau de brouillard, Verrouillage `🔒` et régénération locale.
- **Notes d'expédition partagées des joueurs** : les joueurs peuvent épingler leurs propres marqueurs sur les hexagones explorés.
- **Battlemap tactique liée en 1 clic** : génère une scène carrée `30×22` (`100 px = 5 ft`) fidèle au biome, aux rivières (Région v14 de terrain difficile + pont automatique), aux routes et aux props/murs/lumières du POI de l'hexagone, avec bouton de retour instantané vers l'Atlas.
