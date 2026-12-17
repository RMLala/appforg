# Sauvegarde D1 AppForge — mode isolé sans déploiement

Workflow : `.github/workflows/backup-license-d1.yml`

## Objet

Créer à la demande une sauvegarde complète de la base distante `appforge-licenses`, chiffrée avant publication comme artefact GitHub Actions.

## Garanties de périmètre

Ce workflow :
- valide les secrets Cloudflare et le format de la clé de chiffrement ;
- exporte D1 avec `wrangler d1 export --remote` ;
- chiffre l'export avec AES-256-GCM ;
- supprime le SQL en clair du runner après chiffrement ;
- publie uniquement le fichier chiffré et ses métadonnées SHA-256 ;
- conserve l'artefact 90 jours.

Il n'applique aucune migration, ne déploie pas le Worker, ne modifie aucun secret et n'écrit aucune donnée métier. Il est indépendant du workflow de déploiement de production.

## Exécution

GitHub → Actions → **AppForge D1 — encrypted backup only** → Run workflow → branche `main`.

## Artefact produit

Nom : `appforge-d1-backup-<run_id>`

Contenu :
- `appforge-d1-backup.sql.enc` : sauvegarde AES-256-GCM ;
- `appforge-d1-backup-metadata.json` : base, commit, date, taille et empreinte SHA-256.

Format binaire : signature `AFD1BKP1` (8 octets), IV (12 octets), tag GCM (16 octets), puis texte chiffré.

## Archivage Dropbox

Après exécution, télécharger l'artefact ZIP depuis GitHub Actions, puis déposer le ZIP chiffré dans le dossier d'archives AppForge Infrastructure sur Dropbox. Ne jamais déposer le SQL en clair ni la clé dans Dropbox avec l'archive.

La conservation GitHub de 90 jours est un tampon, pas un substitut à l'archivage durable.

## Restauration

Ne jamais restaurer directement sur la base de production sans décision explicite. Vérifier d'abord SHA-256, déchiffrer avec la clé conservée séparément, puis restaurer et tester sur une base D1 de récupération distincte.
