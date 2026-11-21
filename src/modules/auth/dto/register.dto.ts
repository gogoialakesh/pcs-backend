import {
  IsEmail,
  IsString,
  MinLength,
  MaxLength,
  Matches,
  IsOptional,
  IsEnum,
} from 'class-validator';

export enum TargetExam {
  UPSC = 'UPSC',
  MPSC = 'MPSC',
  UPPSC = 'UPPSC',
  BPSC = 'BPSC',
  RPSC = 'RPSC',
  OTHER = 'OTHER',
}

export class RegisterDto {
  @IsEmail({}, { message: 'Please enter a valid email address.' })
  @MaxLength(255)
  email: string;

  @IsString()
  @Matches(/^[6-9]\d{9}$/, { message: 'Please enter a valid 10-digit Indian phone number.' })
  phone: string;

  @IsString()
  @MinLength(8, { message: 'Password must be at least 8 characters long.' })
  @MaxLength(128, { message: 'Password is too long.' })
  @Matches(/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)/, {
    message: 'Password must contain at least one uppercase letter, one lowercase letter, and one number.',
  })
  password: string;

  @IsString()
  @MinLength(2)
  @MaxLength(50)
  firstName: string;

  @IsString()
  @MinLength(2)
  @MaxLength(50)
  lastName: string;

  @IsOptional()
  @IsEnum(TargetExam)
  targetExam?: TargetExam;

  @IsOptional()
  deviceId?: string;

  @IsOptional()
  deviceName?: string;

  @IsOptional()
  deviceType?: string;
}
