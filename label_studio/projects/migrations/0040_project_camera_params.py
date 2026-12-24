from django.db import migrations, models


class Migration(migrations.Migration):
    dependencies = [
        ('projects', '0039_project_camera_mapping_key'),
    ]

    operations = [
        migrations.AddField(
            model_name='project',
            name='camera_params',
            field=models.TextField(
                blank=True,
                default='',
                help_text='Camera calibration parameters used for camera mapping (fov/pos/euler/intrinsic_k/cam2world_extrinsic_rt/dist_coeff).',
                null=True,
                verbose_name='camera params',
            ),
        ),
    ]
