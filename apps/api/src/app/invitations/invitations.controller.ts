import {
  type AcceptInvitationNewAccountRequest,
  AcceptInvitationNewAccountRequestSchema,
  type AcceptInvitationResponse,
  type CreateInvitationRequest,
  CreateInvitationRequestSchema,
  IdSchema,
  type Invitation,
  type InvitationLookupResponse,
  type InvitationSentResponse,
  type InvitationTokenRequest,
  InvitationTokenRequestSchema,
  type MyInvitation,
} from '@acra/shared-contracts';
import { Body, Controller, Delete, Get, Header, HttpCode, Inject, Param, Post, UseGuards } from '@nestjs/common';
import {
  type AuthContext,
  CurrentAuth,
  CurrentMembership,
  type MembershipContext,
  MinRole,
  Public,
  RequestMeta,
} from '../auth/auth-context';
import { OrganizationGuard } from '../auth/guards';
import { zod } from '../common/zod-validation.pipe';
import { type RequestMeta as Meta } from '../organizations/organizations.service';
import { InvitationsService } from './invitations.service';

/** Invitations of one organization, managed by its admins (ADR-042). */
@Controller('v1/organizations/:orgId/invitations')
@UseGuards(OrganizationGuard)
export class OrganizationInvitationsController {
  constructor(@Inject(InvitationsService) private readonly invitations: InvitationsService) {}

  @Get()
  @MinRole('ADMIN')
  list(@CurrentMembership() membership: MembershipContext): Promise<Invitation[]> {
    return this.invitations.list(membership);
  }

  @Post()
  @MinRole('ADMIN')
  @Header('Cache-Control', 'no-store')
  invite(
    @CurrentAuth() auth: AuthContext,
    @CurrentMembership() membership: MembershipContext,
    @Body(zod(CreateInvitationRequestSchema)) body: CreateInvitationRequest,
    @RequestMeta() meta: Meta,
  ): Promise<InvitationSentResponse> {
    return this.invitations.invite(auth, membership, body, meta);
  }

  @Post(':invitationId/resend')
  @MinRole('ADMIN')
  @Header('Cache-Control', 'no-store')
  resend(
    @CurrentAuth() auth: AuthContext,
    @CurrentMembership() membership: MembershipContext,
    @Param('invitationId', zod(IdSchema)) invitationId: string,
    @RequestMeta() meta: Meta,
  ): Promise<InvitationSentResponse> {
    return this.invitations.resend(auth, membership, invitationId, meta);
  }

  @Delete(':invitationId')
  @MinRole('ADMIN')
  @HttpCode(204)
  async revoke(
    @CurrentAuth() auth: AuthContext,
    @CurrentMembership() membership: MembershipContext,
    @Param('invitationId', zod(IdSchema)) invitationId: string,
    @RequestMeta() meta: Meta,
  ): Promise<void> {
    await this.invitations.revoke(auth, membership, invitationId, meta);
  }
}

/** Invitations from the invitee's side (ADR-042). */
@Controller('v1/invitations')
export class InvitationsController {
  constructor(@Inject(InvitationsService) private readonly invitations: InvitationsService) {}

  /** Pending invitations addressed to the signed-in account. */
  @Get()
  mine(@CurrentAuth() auth: AuthContext): Promise<MyInvitation[]> {
    return this.invitations.mine(auth);
  }

  @Post(':invitationId/accept')
  @HttpCode(200)
  accept(
    @CurrentAuth() auth: AuthContext,
    @Param('invitationId', zod(IdSchema)) invitationId: string,
    @RequestMeta() meta: Meta,
  ): Promise<AcceptInvitationResponse> {
    return this.invitations.accept(auth, invitationId, meta);
  }

  @Post(':invitationId/decline')
  @HttpCode(204)
  async decline(
    @CurrentAuth() auth: AuthContext,
    @Param('invitationId', zod(IdSchema)) invitationId: string,
    @RequestMeta() meta: Meta,
  ): Promise<void> {
    await this.invitations.decline(auth, invitationId, meta);
  }

  /** What an invitation link is for. The token travels in the body, never in a URL. */
  @Public()
  @Post('lookup')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  lookup(
    @Body(zod(InvitationTokenRequestSchema)) body: InvitationTokenRequest,
    @RequestMeta() meta: Meta,
  ): Promise<InvitationLookupResponse> {
    return this.invitations.lookup(body.token, meta);
  }

  /** Accepts through the link for an address without an account: creates it and joins. Then sign in. */
  @Public()
  @Post('accept-new')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  acceptNew(
    @Body(zod(AcceptInvitationNewAccountRequestSchema)) body: AcceptInvitationNewAccountRequest,
    @RequestMeta() meta: Meta,
  ): Promise<AcceptInvitationResponse> {
    return this.invitations.acceptWithNewAccount(body, meta);
  }
}
