# Mada Commerce — identité, utilisateurs et boutiques (V1)

## Décision d'architecture
Les options **Gestion multi-utilisateurs** et **Gestion multi-boutiques** sont indépendantes. Le mode par défaut reste mono-boutique / mono-utilisateur.

| Multi-utilisateurs | Multi-boutiques | Comportement attendu |
|---|---|---|
| Non | Non | Un utilisateur local, une boutique |
| Oui | Non | Plusieurs comptes et rôles sur la même boutique |
| Non | Oui | Un seul compte opérateur avec plusieurs boutiques |
| Oui | Oui | Comptes, rôles et affectations par boutique |

## Modèle de sécurité serveur
- Un tenant est rattaché à une licence et à un produit côté Worker. Le client ne choisit jamais librement un tenant.
- Les mots de passe sont stockés sous forme de dérivés PBKDF2 salés (WebCrypto), jamais en clair.
- Les jetons de session sont aléatoires, stockés uniquement sous forme de hash, courts et révocables.
- Chaque route métier vérifie côté serveur : session valide, tenant actif, membre actif, rôle autorisé et boutique autorisée.
- L'identifiant de boutique envoyé par le client n'est jamais une preuve d'autorisation.
- Les changements de rôle, d'affectation, de statut et les connexions sont audités.
- Le compte propriétaire initial est créé par un flux bootstrap vérifiant la licence active et la preuve d'installation. Aucun compte administrateur partagé ou secret codé en dur.

## Rôles de base
- owner : propriétaire du tenant, paramètres et accès globaux.
- administrator : administration opérationnelle selon délégation.
- manager : gestion des boutiques affectées.
- salesperson : ventes et consultation des produits selon droits.
- cashier : caisse et encaissements.
- stock_manager : mouvements et inventaire.

Les autorisations fines doivent être centralisées dans le Worker, pas dispersées dans l'interface.

## Règles multi-boutiques
- Stocks, ventes, mouvements et caisses doivent porter un store_id.
- Un utilisateur ne lit ou modifie que les boutiques affectées, sauf propriétaire explicitement autorisé.
- Le tableau de bord propriétaire agrège les boutiques après filtrage serveur.
- Les données historiques existantes ne sont jamais réaffectées automatiquement sans migration métier contrôlée.

## Mode hors ligne
Le mono-utilisateur existant reste utilisable hors ligne. En mode multi-utilisateur, le cache local des droits n'est jamais une autorisation serveur. Les actions hors ligne sont mises en file avec utilisateur, tenant, boutique et horodatage; elles sont revalidées à la synchronisation. Une révocation n'est pleinement effective sur un appareil déconnecté qu'à sa prochaine reconnexion.

## Activation / désactivation
- Les deux options sont indépendantes et désactivées par défaut.
- L'activation multi-utilisateurs exige une session propriétaire vérifiée et une connexion au Worker.
- L'activation multi-boutiques exige une boutique principale validée et une affectation explicite.
- La désactivation est bloquée si des comptes, boutiques ou opérations dépendent du mode.
- Aucun effacement ou écrasement de ventes, stocks, clients ou historiques n'est autorisé.

## État d'implémentation — important
Cette étape ajoute uniquement le schéma D1 non destructif et cette spécification. Les routes HTTP d'identité, la matrice de permissions, le cloisonnement des données métier, l'interface de gestion et les tests d'intégration ne sont pas implémentés. **Ne pas appliquer la migration en production et ne pas activer ces options dans l'application à ce stade.**
