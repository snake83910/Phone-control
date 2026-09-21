import { ConflictException, UnauthorizedException } from '@nestjs/common';
import { AdminStatus } from '@prisma/client';
import { AdminAuthService } from './admin-auth.service';

/**
 * L'adresse déjà prise, au premier SSO Trajelys.
 *
 * ── La panne, constatée en production ───────────────────────────────────
 * L'administrateur était créé sans regarder si son adresse était libre. Or
 * `admins.email` est unique sur TOUT le service. Il suffisait que le client
 * ait déjà un compte ici — créé à la main, ou hérité d'un compte Trajelys
 * recréé depuis — pour que Prisma lève une violation de contrainte, remontée
 * en 500.
 *
 * Trajelys traduisait alors tout ce qui n'est pas 401 par « Réessaie dans un
 * instant ». Le client relançait indéfiniment un geste qui ne pouvait pas
 * aboutir.
 *
 * ── L'arbitrage que ces tests figent ────────────────────────────────────
 * L'entreprise est retrouvée par `trajelysUserId` AVANT d'en arriver là : ce
 * compte Trajelys en est le titulaire établi. Un administrateur de CETTE
 * entreprise à la même adresse est donc la même personne, et le rattacher est
 * légitime. Un administrateur d'une AUTRE entreprise ne l'est pas — le lier
 * donnerait la main sur le locataire d'autrui à quiconque ouvre un compte
 * Trajelys avec la bonne adresse.
 */

const ENTREPRISE = { id: 'c-tnab', name: 'TNAB' };
const IDENTITE = { userId: 'u-nouveau', email: 'patron@dsp.fr' };

function monter(parEmail: {
  id: string;
  status: AdminStatus;
  deletedAt: Date | null;
  companyId: string | null;
} | null) {
  const admin = {
    findUnique: jest.fn().mockImplementation(({ where }) => {
      if (where.trajelysUserId) return Promise.resolve(null); // jamais rattaché
      if (where.email) return Promise.resolve(parEmail);
      return Promise.resolve(null);
    }),
    update: jest.fn().mockResolvedValue({}),
    create: jest.fn().mockImplementation(({ data }) =>
      Promise.resolve({
        id: 'a-neuf',
        status: AdminStatus.ACTIVE,
        deletedAt: null,
        companyId: data.companyId,
      }),
    ),
  };

  const service = Object.create(AdminAuthService.prototype) as AdminAuthService;
  Object.assign(service, {
    prisma: { raw: { admin } },
    tokens: {
      hashPassword: jest.fn().mockResolvedValue('hash'),
      generateOpaqueToken: jest.fn().mockReturnValue('alea'),
    },
    logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
  });

  // La méthode est privée : on la vise par son nom, c'est elle l'unité testée.
  const appeler = () =>
    (
      service as unknown as {
        rattacherOuCreer: (
          i: typeof IDENTITE,
          c: typeof ENTREPRISE,
        ) => Promise<{ id: string }>;
      }
    ).rattacherOuCreer(IDENTITE, ENTREPRISE);

  return { appeler, admin };
}

describe('premier SSO Trajelys, adresse déjà connue', () => {
  it('crée le compte quand l’adresse est libre', async () => {
    const { appeler, admin } = monter(null);

    const resultat = await appeler();

    expect(resultat.id).toBe('a-neuf');
    expect(admin.create).toHaveBeenCalledTimes(1);
    // Rattaché à l'entreprise retrouvée, et fermé au mot de passe.
    const donnees = admin.create.mock.calls[0][0].data;
    expect(donnees.companyId).toBe(ENTREPRISE.id);
    expect(donnees.trajelysUserId).toBe(IDENTITE.userId);
    expect(donnees.ssoOnly).toBe(true);
  });

  it('rattache le compte existant de LA MÊME entreprise', async () => {
    // Le cas qui levait un 500 : compte recréé côté Trajelys, ou administrateur
    // créé à la main avant la vente de l'option.
    const { appeler, admin } = monter({
      id: 'a-existant',
      status: AdminStatus.ACTIVE,
      deletedAt: null,
      companyId: ENTREPRISE.id,
    });

    const resultat = await appeler();

    expect(resultat.id).toBe('a-existant');
    expect(admin.create).not.toHaveBeenCalled();
    expect(admin.update).toHaveBeenCalledWith({
      where: { id: 'a-existant' },
      data: { trajelysUserId: IDENTITE.userId },
    });
  });

  it('REFUSE le compte d’une autre entreprise, et ne le touche pas', async () => {
    // Le rattacher donnerait le locataire d'autrui à qui ouvre un compte
    // Trajelys avec la bonne adresse. C'est la ligne à ne pas franchir.
    const { appeler, admin } = monter({
      id: 'a-ailleurs',
      status: AdminStatus.ACTIVE,
      deletedAt: null,
      companyId: 'c-une-autre',
    });

    await expect(appeler()).rejects.toBeInstanceOf(ConflictException);
    expect(admin.update).not.toHaveBeenCalled();
    expect(admin.create).not.toHaveBeenCalled();
  });

  it('refuse un conflit par CONFLIT, pas par erreur serveur', async () => {
    // 409 et non 500 : Trajelys en tire « ce n'est pas passager » au lieu de
    // « réessaie dans un instant ». C'est tout l'objet du correctif.
    const { appeler } = monter({
      id: 'a-ailleurs',
      status: AdminStatus.ACTIVE,
      deletedAt: null,
      companyId: 'c-une-autre',
    });

    await expect(appeler()).rejects.toMatchObject({ status: 409 });
  });

  it.each([
    ['désactivé', { status: AdminStatus.DISABLED, deletedAt: null }],
    ['supprimé', { status: AdminStatus.ACTIVE, deletedAt: new Date() }],
  ])(
    'ne ressuscite pas un compte %s de la même entreprise',
    async (_nom, etat) => {
      // L'authentification unique ne doit pas servir de contournement à une
      // exclusion décidée dans ce produit.
      const { appeler, admin } = monter({
        id: 'a-exclu',
        companyId: ENTREPRISE.id,
        ...etat,
      });

      await expect(appeler()).rejects.toBeInstanceOf(UnauthorizedException);
      expect(admin.update).not.toHaveBeenCalled();
      expect(admin.create).not.toHaveBeenCalled();
    },
  );

  it('n’invente pas d’adresse quand Trajelys n’en fournit pas', async () => {
    // Le jeton Supabase peut ne pas porter d'email. Une adresse vide
    // entrerait en collision avec la prochaine, et deux comptes distincts
    // n'en feraient qu'un.
    const { appeler, admin } = monter(null);
    await appeler();
    expect(admin.create.mock.calls[0][0].data.email).toBe('patron@dsp.fr');

    const sansEmail = Object.create(AdminAuthService.prototype) as AdminAuthService;
    Object.assign(sansEmail, {
      prisma: { raw: { admin } },
      tokens: {
        hashPassword: jest.fn().mockResolvedValue('h'),
        generateOpaqueToken: jest.fn().mockReturnValue('a'),
      },
      logger: { log: jest.fn(), warn: jest.fn() },
    });
    await (
      sansEmail as unknown as {
        rattacherOuCreer: (i: unknown, c: unknown) => Promise<unknown>;
      }
    ).rattacherOuCreer({ userId: 'u-sans-mail' }, ENTREPRISE);

    expect(admin.create.mock.calls[1][0].data.email).toBe(
      'trajelys-u-sans-mail@sso.local',
    );
  });
});
