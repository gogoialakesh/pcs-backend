import { IsEmail, IsString, MinLength } from 'class-validator';

export class VerifyEmailDto {
  @IsString()
  @MinLength(10)
  token: string;
}

export class ResendVerificationDto {
  @IsEmail({}, { message: 'Please enter a valid email address.' })
  email: string;
}
