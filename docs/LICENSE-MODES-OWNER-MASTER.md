# AppForge V3 — modes de licence et OWNER MASTER

## Modèle commercial

Le Worker distingue désormais trois valeurs techniques dans `licenses.license_mode` :

- `individual` : licence commerciale individuelle. Valeur par défaut non destructive pour les licences existantes.
- `collaborative` : licence commerciale organisationnelle autorisant un Workspace partagé, uniquement si la politique produit autorise Cloud + collaboration + Workspace.
- `owner_master` : licence interne d'administration AppForge, distincte des licences client.

La formule commerciale reste indépendante : `monthly`, `annual`, `lifetime` (stockée dans `plan` / `license_type`). Ne pas réutiliser `license_type` pour stocker le mode d'accès.

## Règles d'accès

### Individuelle
- Un titulaire commercial.
- Peut utiliser les fonctionnalités Cloud personnelles lorsque les droits Cloud de la licence et du produit l'autorisent.
- Ne peut pas créer, rejoindre ni administrer un Workspace collaboratif.
- Une politique produit collaborative ne transforme jamais une licence individuelle en licence collaborative.

### Collaborative
- Une licence commerciale organisationnelle partagée par plusieurs comptes nominatifs.
- Le compte initial reçoit le rôle Owner ; les membres invités reçoivent Editor ou Viewer.
- Les collaborateurs ne consomment pas une licence commerciale distincte.
- La politique produit doit être activée avant la création de licences collaboratives.
- Les droits de la licence et les plafonds produit continuent à s'appliquer.

### OWNER MASTER
- Licence interne à vie, sans date d'expiration, rattachée au Product ID AppForge Studio principal configuré par `BM_OWNER_PRODUCT_ID`.
- Accès à la console Business Manager et à ses opérations d'administration transversales sur les Product ID actifs : création et administration des applications et licences, politiques produit et gestion des droits.
- Ne constitue pas une licence client individuelle ou collaborative et ne crée pas de siège Workspace.
- Le jeton doit être signé, lié à l'installation autorisée et la licence doit rester active, payée/confirmée et non révoquée.
- Pour les routes protégées `/admin/*`, le client transmet la preuve dans `X-AppForge-Owner-Token` et l'identifiant d'installation dans `X-AppForge-Installation-ID` ; les valeurs ne sont jamais placées dans l'URL. Le Worker autorise ces routes après vérification complète de la licence OWNER MASTER.
- Les limites d'appareils de l'activation de la licence propriétaire restent applicables ; « droit partout » signifie administration de tous les produits depuis le Business Manager, pas exemption des contrôles de sécurité.
- La licence Owner existante est migrée vers `owner_master` sans changer son identifiant, son code, son état, sa date de création ni ses activations.

## Migration

La migration additive `0014_license_modes_owner_master.sql` :
- ajoute `license_mode` avec une valeur par défaut `individual` ;
- classe les licences historiques dont `license_type/plan = owner` en `owner_master` ;
- conserve en `collaborative` les licences déjà rattachées à un Workspace existant ;
- conserve les autres licences en `individual` ;
- n'altère pas les dates d'expiration ni les données de paiement.

Aucune migration distante n'est exécutée par cette branche. Appliquer la migration au D1 de production uniquement après sauvegarde et revue.

## Contrôles automatisés

Les tests ajoutés couvrent :
- la création d'une licence collaborative lorsque la politique produit l'autorise ;
- le refus d'un Workspace pour une licence individuelle, même si la collaboration est activée au niveau produit ;
- la création d'une licence OWNER MASTER à vie ;
- l'accès du OWNER MASTER à la liste de tous les produits via le Business Manager ;
- le refus de créer une licence OWNER MASTER sur un Product ID client.

## Limites et points de mise en service

- Les interfaces AppForge Studio V15 et Business Manager doivent exposer explicitement le champ `licenseMode` dans les formulaires et listes de licences ; le Worker accepte le champ et applique les contrôles serveur, mais une interface non mise à jour continuera à créer des licences individuelles par défaut.
- Le Worker ne rend pas automatiquement une application cliente collaborative : le client doit intégrer les API Workspace et son modèle de données.
- La synchronisation Workspace actuelle utilise des snapshots versionnés et une détection de conflit ; elle ne garantit pas à elle seule du temps réel ni une fusion métier.
- Le mode fichier partagé LAN nécessite un service local dédié ; il n'est pas fourni par cette migration.
- Vérifier la version réellement déployée, exécuter toute la suite de tests, puis faire une recette sur deux appareils avant activation commerciale.
